import crypto from "node:crypto";
import fs from "node:fs";
import { Transform, pipeline, type Readable } from "node:stream";
import Fastify, { type FastifyInstance } from "fastify";
import type { ImapFlow } from "imapflow";
import cors from "@fastify/cors";
import compress from "@fastify/compress";
import { loadConfig, type AppConfig, type ProviderConfig } from "./util/config.js";
import { log } from "./util/log.js";
import { corsFor, fromBrowser } from "./util/cors.js";
import { publicUrlFor } from "./util/publicUrl.js";
import { Store } from "./state/store.js";
import { ImapPool } from "./imap/pool.js";
import { DISCOVERED_PREFIX, discoveredKind, emailDomain, providerForEmail, resolveLoginProvider, resolveProviderName, resolveProvider, type LoginProvider } from "./auth/providers.js";
import { ProviderDiscovery, storedDiscoveredProvider } from "./auth/discovery.js";
import { sealCredentials, openCredentials, seal, sealPlace, unseal, type Credentials } from "./auth/credentials.js";
import { isTied, LoginForOtherServer, loginTargets, mailMoved, mayUse, mustSignInAgain, storedLogin, tie } from "./auth/storedLogin.js";
import {
  attemptTag,
  credentialTag,
  generationValid,
  makeSession,
  sessionGeneration,
  signSession,
  verifySession,
  type SessionToken,
} from "./auth/session.js";
import { blobCacheLimits, configureBlobCache } from "./jmap/blobs.js";
import { currentEmailId } from "./jmap/movedEmails.js";
import { buildSession, sessionState } from "./jmap/session.js";
import { finishSendingInTime } from "./jmap/methods/submission.js";
import { forgetSieveCapabilities, keepSieveCapabilitiesIn, knownSieveCapabilities, sieveCapabilities } from "./sieve/capabilities.js";
import { fetchScriptBlob, scriptNameFromBlobId } from "./jmap/methods/sieve.js";
import { KNOWN_CAPABILITIES } from "./jmap/capabilities.js";
import { keepDavFeaturesIn } from "./carddav/features.js";
import { forgetSharing } from "./sharing/owncloud.js";
import { requestBegins } from "./jmap/emailState.js";
import { dispatch, isRequestEnvelope, NOT_REQUEST_PROBLEM } from "./jmap/router.js";
import { makeLegacyMethods } from "./backends/legacy.js";
import { EventSourceHub, type StreamSession } from "./jmap/eventsource.js";
import { isSameMailbox } from "./imap/sameMailbox.js";
import { imapErrorDetails, isCredentialRefusal, isFolderOf, openImap } from "./imap/client.js";
import { LoginLimiter, type LoginOutcome } from "./auth/loginLimit.js";
import { StoredPasswordChecks, type CheckAttemptResult } from "./auth/storedCheck.js";
import { BasicLoginCache } from "./auth/basicCache.js";
import { LOGIN_GRANT_HEADER, LoginGrants } from "./auth/loginGrant.js";
import { PushDispatcher } from "./push/dispatcher.js";
import { PushIdleManager } from "./push/idle.js";
import { CalendarWatcher } from "./push/calendar-watch.js";
import { forgetMailboxLists } from "./jmap/methods/mailbox.js";
import { calendarEventState, calendarsAvailable, isKnownEventState, lastServedEventState } from "./jmap/methods/calendars.js";

import { loadGmailConfig } from "./gmail/config.js";
import { GmailStore } from "./gmail/store.js";
import { GmailConnection } from "./gmail/connection.js";
import { isBridgeSecret, registerGmailBackend } from "./gmail/backend.js";
import { registerGmailRoutes } from "./gmail/routes.js";
import { Access, secretSetting, type CodeUse } from "./admin/access.js";
import { apiToken, PAGE, registerApi, registerPage } from "./admin/routes.js";
import { AdminService, VERSION } from "./admin/service.js";
import { SettingsFile } from "./admin/settings.js";

const cfg = loadConfigOrExit();
const gmailConfig = loadGmailConfig(cfg.publicUrl);
// Every database the proxy uses is checked against VAULT_KEY before any is
// opened, so a mistyped key changes no file.
openOrExit(() => {
  Store.verifyVaultKey(cfg.dataDir, cfg.vaultKey);
  if (gmailConfig) GmailStore.verifyVaultKey(cfg.dataDir, cfg.vaultKey);
});
const store = openOrExit(() => new Store(cfg.dataDir, cfg.vaultKey));
keepDavFeaturesIn(store);
keepSieveCapabilitiesIn(store);
// The proxy's own page and the admin API (admin/routes.ts). ADMIN_PAGE=off
// takes the page away, for deployments that are configured by file only.
const settings = settingOrExit(() => new SettingsFile(cfg.dataDir));
const pageOn = settingOrExit(() => onOff("ADMIN_PAGE", true));
const adminToken = settingOrExit(() => apiToken());
// With the token shared, Bulwark and the page answer at one address.
const together = adminToken !== null;
const access = settingOrExit(
  () => new Access(settings, { setupCode: secretSetting("SETUP_CODE"), strict: together, announce: printCode }),
);
// Puts the saved mail servers in use, before anything logs in anywhere.
const service = new AdminService(cfg, settings, {
  gmail: !!gmailConfig,
  accounts: () => store.accountCounts(),
  hooks: {
    changed: (id, before) => serverChanged(id, before, resolveProvider(cfg, id)),
    removed: (id, before) => dropAccounts(id, before),
    gone: (id, before) => serverGone(id, before),
  },
});
// What another container on the same volume saved, or the command that forgets the password.
const settingsTimer = setInterval(() => service.use(), 2_000);
settingsTimer.unref();
configureBlobCache(cfg.blobCache);
// Accounts whose mail server is gone keep everything for a month, in case it
// comes back (a providers file that wasn't mounted, usually). The sweep at the
// start only takes note of them: whatever went wrong with this start, there is
// time to see the log and stop it.
const ORPHANS_KEPT_DAYS = 30;
const DAY_MS = 24 * 60 * 60_000;
/** Whether the accounts of `kind` have a mail server. Discovered ones get theirs back from their domain. */
const isConfigured = (kind: string): boolean => kind.startsWith(DISCOVERED_PREFIX) || Object.hasOwn(cfg.providers, kind);
function sweepOrphans(mayDelete: boolean): void {
  for (const { kind, accounts, deleted } of store.sweepOrphans(isConfigured, { keepMs: ORPHANS_KEPT_DAYS * DAY_MS, gapMs: 2 * DAY_MS, mayDelete })) {
    if (deleted) {
      log.warn({ server: kind, accounts }, `deleted accounts whose mail server has not been configured for ${ORPHANS_KEPT_DAYS} days, with their identities and signatures`);
    } else if (!mayDelete) {
      log.warn(
        { server: kind, accounts },
        `accounts belong to a mail server that is not configured. They can't be used until it is again; after ${ORPHANS_KEPT_DAYS} days they are deleted with their identities and signatures`,
      );
    }
  }
}
sweepOrphans(false);
const orphanTimer = setInterval(() => sweepOrphans(true), 60 * 60_000);
orphanTimer.unref();
tieLoginsOfEarlierVersions();
// Mail servers of email domains providers.json does not list, when DISCOVERY
// is set. Those a login proved were kept in the database and serve their
// accounts again after a restart.
const discovery = new ProviderDiscovery(cfg.discovery ?? { sources: [], allowedHosts: [] });
if (discovery.enabled) loadDiscoveredProviders();
const pool = new ImapPool(cfg, store);
const hub = new EventSourceHub();
const dispatcher = new PushDispatcher(store, hub, (id) => store.getAccountById(id));
const idleManager = new PushIdleManager(cfg, store, hub);

// Hook the store so every counter bump (Email/set, Mailbox/set, IDLE arrival,
// EmailSubmission/set...) feeds the same fan-out path. The dispatcher
// debounces internally so a Email/set that bumps both `email` and `mailbox`
// in quick succession only produces one StateChange to each subscriber.
store.setStateListener((accountId, kind, state) => dispatcher.onBump(accountId, kind, state));

// The dispatcher tells the idle manager when the verified-subscription set
// changed so it can spin up or tear down INBOX IDLE workers without needing
// to sweep the DB on every JMAP call.
dispatcher.setHooks({ onSubscriberChange: idleManager.onSubscriberChange });
// Open event streams want new mail as it arrives too, so they keep the
// account's IDLE worker running as well.
hub.setStreamsListener(idleManager.onStreamsChange);

// Passwords the mail server accepted next to the stored one, by account and
// credential tag, until when (epoch ms). A second device's password then
// costs one login per cache lifetime, not a check of the stored one each
// time. Forgotten when the account's credentials change.
const confirmedAlongside = new Map<number, Map<string, number>>();
const CONFIRMED_ALONGSIDE_MS = 60 * 60_000;

// Attempts of the open checks of stored passwords (see recordSignIn), and what
// happens to a check that has no answer after a day.
const checks = new StoredPasswordChecks((accountId) => runCheckAttempt(accountId), {
  expire: (accountId) => expireCheck(accountId),
});

// When an account's credential generation moves, nothing logged in with the
// old credentials keeps serving it: pooled connections close, the IDLE worker
// starts over, and event streams of sessions that are no longer valid end.
// Cached Basic logins check the generation themselves.
store.setCredentialListener(credentialsChanged);
function credentialsChanged(accountId: number): void {
  confirmedAlongside.delete(accountId);
  const row = store.getAccountById(accountId);
  if (!row?.cred_check_tag) checks.close(accountId);
  hub.closeWhere(accountId, (s) => !row || !generationValid(s.gen, s.tag, row.cred_gen, row.cred_rotated_by));
  pool.retire(accountId);
  idleManager.onCredentialsChanged(accountId);
}

// Spin up idle workers for any verified subscription that survived a previous
// run. Failure here is non-fatal (the next reconnect will try again), so we
// don't await — the server should come up even if a single account's IMAP is
// temporarily unreachable.
void idleManager.sync().catch((err) =>
  log.warn({ err: (err as Error).message }, "idle: initial sync failed"),
);

// Calendar changes made elsewhere reach open event streams by polling; see
// push/calendar-watch.ts. CALDAV_POLL_SECONDS sets the interval.
const calendarWatcher = new CalendarWatcher({
  intervalMs: cfg.caldavPollSeconds * 1000,
  accounts: () => hub.accountIds(),
  accountById: (id) => store.getAccountById(id),
  stateOf: async (account) => {
    if (!calendarsAvailable(resolveProvider(cfg, account.kind))) return null;
    const { provider, creds } = storedLogin(cfg, account);
    const state = await calendarEventState({ account, provider, creds });
    return isKnownEventState(state) ? state : null;
  },
  served: lastServedEventState,
  publish: (account, state) =>
    hub.publish(account, { "@type": "StateChange", changed: { [String(account.id)]: { CalendarEvent: state } } }),
});
calendarWatcher.start();

const app = Fastify({
  loggerInstance: log,
  bodyLimit: cfg.limits.maxSizeRequest,
  // Behind a reverse proxy the socket address is the proxy's; TRUST_PROXY names
  // the proxy by address or range, so `req.ip` is the client it forwarded,
  // which the login limits count by.
  trustProxy: cfg.trustProxy.length > 0 ? cfg.trustProxy : false,
  // The download URL carries the attachment's file name as a path segment.
  // Fastify's default cap of 100 characters answers longer ones with a 404,
  // which a client shows as an empty attached message; percent-encoding
  // triples non-ASCII names, so leave room for a 255-byte name.
  routerOptions: { maxParamLength: 1024 },
});

/**
 * True when a reverse proxy names the client and TRUST_PROXY doesn't cover it:
 * everyone who comes through it then counts as one address.
 */
const isSharedAddress = (req: { headers: Record<string, unknown>; ip: string; socket: { remoteAddress?: string } }): boolean =>
  req.headers["x-forwarded-for"] !== undefined && req.ip === req.socket.remoteAddress;
let sharedAddressLoggedAt = -Infinity;
let sharedHoldLogged = false;
app.addHook("onRequest", async (req) => {
  if (!isSharedAddress(req) || Date.now() - sharedAddressLoggedAt < 60 * 60_000) return;
  sharedAddressLoggedAt = Date.now();
  log.warn(
    { address: req.ip },
    "X-Forwarded-For comes from an address TRUST_PROXY does not cover. If that is your reverse proxy, set TRUST_PROXY to it: until then all its clients count as one address, and the wrong passwords of one hold the others",
  );
});

await app.register(cors, { delegator: (req, done) => done(null, corsFor(req.url ?? "")) });
// JMAP responses with bodyValues are large, highly compressible JSON —
// hundreds of KB shrink to tens. The SSE route is unaffected: it writes to
// reply.raw directly, bypassing the onSend hook this plugin uses.
await app.register(compress, { global: true, threshold: 1024 });

// Failed logins by callers without a session are counted before anything
// reaches the mail server (see auth/loginLimit.ts).
const logins = new LoginLimiter({ onAddressHeld: warnSharedHold });

/**
 * One user name is held long before a whole address is, so a held address
 * usually has many logins behind it. Without TRUST_PROXY that can be the
 * reverse proxy, and everyone who comes through it. Logged once per start.
 */
function warnSharedHold(address: string): void {
  if (cfg.trustProxy.length > 0 || sharedHoldLogged) return;
  sharedHoldLogged = true;
  log.warn(
    { address },
    "many logins from this address failed, so new logins from it are on hold for up to 15 minutes, and TRUST_PROXY is not set. If this is your reverse proxy, everyone behind it is on hold: set TRUST_PROXY to its address and have it send X-Forwarded-For, so each client is counted on its own",
  );
}

// With LOGIN_GRANT_SECRET set, an address without an account here signs in
// only with a grant from the operator's webmail (auth/loginGrant.ts).
const grants = cfg.loginGrantSecret ? new LoginGrants(cfg.loginGrantSecret, cfg.publicUrl) : null;

/**
 * True after logging it when the login of `username` is refused for want of
 * a grant: a new address without a valid one. Runs before the provider is
 * looked up, so a refused caller reaches no mail server and no discovery.
 */
function grantMissing(headers: Record<string, string | string[] | undefined>, username: string): boolean {
  if (!grants || store.hasAccountForUsername(username)) return false;
  const check = grants.check(headers[LOGIN_GRANT_HEADER], username);
  if (!check.ok) {
    log.warn(
      { reason: check.reason },
      "login refused: an address without an account needs a login grant from the operator's webmail (LOGIN_GRANT_SECRET)",
    );
    return true;
  }
  log.info({ username, grantedTo: check.claims.pri || null }, "new account admitted with a login grant");
  return false;
}

const gmailStore = gmailConfig ? openOrExit(() => new GmailStore(cfg.dataDir, cfg.vaultKey)) : null;
// Operational counters only (no addresses, subjects or bodies): pending/uncertain sends are the ones to watch.
const gmailHooks: { push?: import("./gmail/push.js").GmailPush } = {};
app.get("/healthz", async () => ({ ok: true, ...(gmailStore && gmailConfig?.schedule ? { gmailSchedule: gmailStore.scheduleStats() } : {}), ...(gmailHooks.push ? { gmailPush: gmailHooks.push.stats() } : {}) }));

if (gmailConfig && gmailStore) {
  const connection = new GmailConnection(gmailConfig, gmailStore);
  registerGmailBackend(app, cfg, gmailConfig, gmailStore, connection, gmailHooks, undefined, logins);
  await app.register(registerGmailRoutes, { config: gmailConfig, connection, store: gmailStore, tokens: gmailStore });
  app.addHook("onClose", async () => gmailStore.close());
}

if (pageOn) await registerPage(app as unknown as FastifyInstance, { access, service, together, sharedAddress: isSharedAddress });
await registerApi(app as unknown as FastifyInstance, { token: adminToken, service, hasPassword: () => access.hasPassword });

/** Ends the account's sessions here, and everything that is signed in to its mail server. */
function disconnect(accountId: number): void {
  hub.closeWhere(accountId, () => true);
  pool.retire(accountId);
  idleManager.onCredentialsChanged(accountId);
}

/**
 * An admin removed this mail server here: its accounts are deleted with all
 * that is kept for them. The page says so before (`ui.servers.remove_body`).
 */
function dropAccounts(kind: string, before: ProviderConfig): void {
  forgetSieveCapabilities(before);
  forgetSharing(before);
  for (const { id } of store.accountsOfKind(kind)) {
    checks.close(id);
    store.deleteAccount(id);
    disconnect(id);
  }
}

/**
 * The mail server is no longer among the settings, but nobody removed it here:
 * another container did, or somebody edited the file. Its accounts can't be
 * used and stay for as long as those of any missing server (sweepOrphans).
 */
function serverGone(kind: string, before: ProviderConfig): void {
  forgetSieveCapabilities(before);
  forgetSharing(before);
  const accounts = store.accountsOfKind(kind);
  log.warn({ server: kind, accounts: accounts.length }, "a mail server disappeared from the settings; its accounts are signed out and kept for now");
  for (const { id } of accounts) disconnect(id);
}

/**
 * The settings of a mail server changed. Where its accounts' logins would now
 * go somewhere they were not accepted (mustSignInAgain), they are erased and
 * their sessions end; otherwise they are tied to the new settings and people
 * stay signed in. An account that already signed in with the new settings, at
 * another container, keeps its login. Returns how many were erased.
 */
function serverChanged(kind: string, before: ProviderConfig, after: ProviderConfig): number {
  forgetSieveCapabilities(before);
  forgetSieveCapabilities(after);
  forgetSharing(before);
  forgetSharing(after);
  if (!mustSignInAgain(before, after)) tieAccounts(kind, loginTargets(before), after);
  const moved = mailMoved(before, after);
  let erased = 0;
  for (const row of store.accountsOfKind(kind)) {
    // Connections made with the old settings end either way.
    if (hasLoginForServer(row)) credentialsChanged(row.id);
    else {
      if (row.vault.length) erased++;
      store.forgetLogin(row.id, moved);
    }
  }
  return erased;
}

/** Seals the logins that are tied to `was` again, tied to the settings in `now`. */
function tieAccounts(kind: string, was: string | undefined, now: ProviderConfig): void {
  for (const row of store.accountsOfKind(kind)) {
    const place = sealPlace.account(row.slug);
    const again = (sealed: Buffer): Buffer => {
      try {
        const creds = JSON.parse(unseal(cfg.vaultKey, place, sealed).toString("utf8")) as Credentials;
        return creds.server === was ? seal(cfg.vaultKey, place, Buffer.from(JSON.stringify(tie(creds, now)), "utf8")) : sealed;
      } catch {
        return sealed;
      }
    };
    store.replaceVaults(row.id, again(row.vault), row.cred_check_vault ? again(row.cred_check_vault) : null);
  }
}

/**
 * Versions before 1.2.0 stored the logins of discovered servers without
 * saying for which server. At the first start of this version they are tied to
 * the one kept for their domain, once per database: a login without a server
 * that turns up later (an earlier version ran in between) proves nothing about
 * the server that is kept then, and its owner signs in again.
 */
function tieLoginsOfEarlierVersions(): void {
  const done = "discovered_logins_tied";
  if (store.meta(done)) return;
  for (const row of store.discoveredProviders()) {
    const p = storedDiscoveredProvider(row.domain, row.config, { sources: [], allowedHosts: [] });
    if (p) tieAccounts(discoveredKind(row.domain), undefined, p);
  }
  store.setMeta(done, "1");
}

/** False when the account's stored login is not for the server it has now, or there is none: its sessions sign in again. */
function hasLoginForServer(account: AccountRow): boolean {
  if (!isTied(cfg, account.kind)) return true;
  try {
    resolveProvider(cfg, account.kind);
  } catch {
    return false;
  }
  try {
    storedLogin(cfg, account);
    return true;
  } catch (e) {
    return !(e instanceof LoginForOtherServer);
  }
}

function sendLimited(
  reply: import("fastify").FastifyReply,
  gate: { status: 429 | 503; retryAfterSec: number; error?: string },
) {
  reply.header("Retry-After", String(gate.retryAfterSec));
  return reply
    .code(gate.status)
    .send({ error: gate.error ?? (gate.status === 429 ? "too many failed logins" : "too many logins in progress") });
}

// Login names and secrets longer than this are not credentials anyone uses.
const MAX_USERNAME_LENGTH = 512;
const MAX_SECRET_LENGTH = 16_384;
const LOGIN_MECHS = new Set(["PLAIN", "LOGIN", "XOAUTH2"]);

// The mail server gave no answer about the password: it can't be reached, or
// asks to try again later. Not a wrong password, so not a 401.
const MAIL_SERVER_UNAVAILABLE = { ok: false, status: 503, retryAfterSec: 30, error: "the mail server can't be reached; try again later" } as const;

/** False for a login without a password or token, which no mail server is asked about. */
const hasSecret = (creds: Credentials): boolean => !!creds.password || (creds.mech === "XOAUTH2" && !!creds.accessToken);

interface LoginBody {
  username: string;
  password?: string;
  accessToken?: string;
  provider?: string;
  mech?: "PLAIN" | "LOGIN" | "XOAUTH2";
}

/** The `/api/login` body when every field has the expected type, else null. */
function parseLoginBody(body: unknown): LoginBody | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  const optional = (v: unknown, max: number) => v === undefined || (typeof v === "string" && v.length <= max);
  if (typeof b.username !== "string" || b.username === "" || b.username.length > MAX_USERNAME_LENGTH) return null;
  if (!optional(b.password, MAX_SECRET_LENGTH) || !optional(b.accessToken, MAX_SECRET_LENGTH)) return null;
  if (b.provider !== undefined && (typeof b.provider !== "string" || !Object.hasOwn(cfg.providers, b.provider))) {
    return null;
  }
  if (b.mech !== undefined && (typeof b.mech !== "string" || !LOGIN_MECHS.has(b.mech))) return null;
  return b as unknown as LoginBody;
}

/**
 * With the Gmail backend configured, a bridge secret is never a mail password:
 * it is answered 401 and is not offered to an IMAP server.
 */
function bridgeSecretOffered(...secrets: (string | undefined)[]): boolean {
  return !!gmailConfig && secrets.some((s) => isBridgeSecret(s));
}

/** The tag repeats of a sign-in are known by. After a change of the mail servers it is another one. */
const attemptOf = (creds: Credentials, provider?: string): string =>
  attemptTag(cfg.vaultKey, creds, provider, cfg.providers, cfg.defaultProvider);

/**
 * The provider a login uses (see resolveLoginProvider), or null after
 * logging that the email domain has none. Discovery runs here, so callers
 * hold a login slot first: a caller can't make the proxy look up domains
 * faster than the login limits allow.
 */
async function loginProvider(username: string, explicit?: string): Promise<LoginProvider | null> {
  const found = await resolveLoginProvider(
    cfg,
    { explicit, username },
    discovery.enabled ? (domain) => discovery.discover(domain) : undefined,
  );
  if (!found) {
    log.warn(
      { domain: emailDomain(username) ?? null, defaultProvider: cfg.defaultProvider, discovery: discovery.enabled },
      discovery.enabled
        ? "login refused: the email domain is not in providers.json, discovery found no usable mail servers, and DEFAULT_PROVIDER names no provider"
        : !service.configured
          ? "login refused: no mail server is set up yet; open the proxy's page"
          : cfg.providersFile
            ? "login refused: the email domain is not in providers.json and DEFAULT_PROVIDER names no provider"
            : "login refused: no saved mail server is for this email domain",
    );
  }
  return found;
}

/** After a login a discovered provider served succeeded: keep it for the domain's accounts. */
function keepDiscovered(found: LoginProvider): void {
  const discovered = found.provider.discovered;
  if (!discovered || !cfg.discovered) return;
  const json = JSON.stringify(found.provider);
  const before = cfg.discovered.get(discovered.domain);
  if (before && JSON.stringify(before) === json) return;
  cfg.discovered.set(discovered.domain, structuredClone(found.provider));
  // The domain names other servers now. Whoever signed in at the old ones signs
  // in again; until then nothing sends their logins to the new ones.
  if (before) serverChanged(found.name, before, found.provider);
  try {
    store.saveDiscoveredProvider(discovered.domain, json);
  } catch (e) {
    log.warn({ domain: discovered.domain, err: (e as Error).message }, "could not keep the discovered provider in the database");
  }
}

/** Discovered providers kept by earlier logins, checked again against today's rules. */
function loadDiscoveredProviders(): void {
  let kept = 0;
  for (const row of store.discoveredProviders()) {
    const p = storedDiscoveredProvider(row.domain, row.config, cfg.discovery!);
    if (!p) {
      log.warn({ domain: row.domain }, "a kept discovered provider no longer passes the discovery rules; not used");
      continue;
    }
    cfg.discovered?.set(row.domain, p);
    kept++;
  }
  if (kept) log.info({ providers: kept }, "discovered providers kept by earlier logins loaded");
}

/**
 * The provider a login goes to, or null when it is turned away before the mail
 * server is asked. That ends `gate` and counts like a refused password, so a
 * caller can't probe domains without limit. An exception ends it as well:
 * other requests with the same password wait for it.
 */
async function admittedTo(
  gate: { finish(outcome: LoginOutcome): void },
  headers: Record<string, string | string[] | undefined>,
  username: string,
  provider?: string,
) {
  try {
    const found = grantMissing(headers, username) ? null : await loginProvider(username, provider);
    if (!found) gate.finish("unasked");
    return found;
  } catch (e) {
    gate.finish("error");
    throw e;
  }
}

app.post("/api/login", async (req, reply) => {
  const body = parseLoginBody(req.body);
  if (!body) return reply.code(400).send({ error: "invalid login request" });
  if (bridgeSecretOffered(body.password, body.accessToken)) return reply.code(401).send({ error: "auth failed" });

  const creds: Credentials = {
    mech: body.mech ?? (body.accessToken ? "XOAUTH2" : "PLAIN"),
    username: body.username,
    password: body.password,
    accessToken: body.accessToken,
  };

  const gate = await logins.begin(req.ip, body.username, { attempt: attemptOf(creds, body.provider), client: reply.raw });
  if (!gate.ok) {
    if (gate.status !== 401) return sendLimited(reply, gate);
    await logins.waitLikeRefusal(gate.waitMs, reply.raw);
    return reply.code(401).send({ error: "auth failed" });
  }
  const found = await admittedTo(gate, req.headers, body.username, body.provider);
  if (!found) return reply.code(401).send({ error: "auth failed" });
  const { name: providerName, provider } = found;
  // verify by opening an IMAP session once
  let probe;
  try {
    probe = await openImap({ provider, creds });
  } catch (e) {
    const refused = isCredentialRefusal(e);
    gate.finish(refused ? "refused" : "error");
    log.warn({ ...imapErrorDetails(e), provider: providerName }, "login IMAP probe failed");
    // The mail server's answer stays in the log: a caller without a session learns only that it failed.
    if (refused || !hasSecret(creds)) return reply.code(401).send({ error: "auth failed" });
    return sendLimited(reply, MAIL_SERVER_UNAVAILABLE);
  }
  gate.finish("accepted");
  keepDiscovered(found);

  const slug = `${providerName}:${body.username}`;
  const tag = credentialTag(cfg.vaultKey, creds);
  const signedIn = await recordSignIn({ slug, providerName, provider, creds, tag, probe });
  if (!signedIn.ok) {
    probe.logout().catch(() => {});
    return sendLimited(reply, signedIn);
  }
  const account = signedIn.account;
  // Reuse the probe as the account's pooled connection instead of logging out
  // and paying a second TCP+TLS+LOGIN when the client's first JMAP call lands.
  pool.adopt(account, probe);
  const token = signSession(
    cfg.sessionHmacKey,
    makeSession({ accountSlug: slug, username: body.username, gen: account.cred_gen, cf: tag }),
  );
  return { token, accountId: String(account.id), apiUrl: `${publicUrlFor(cfg, req)}/jmap` };
});

// Ends the caller's own session token. Other sessions of the account, and the
// account's stored credentials, stay as they are.
app.post("/api/logout", async (req, reply) => {
  const h = req.headers["authorization"];
  const token = typeof h === "string" && h.startsWith("Bearer ") ? h.slice("Bearer ".length).trim() : "";
  const session = token ? bearerSession(token) : null;
  if (!session) return send401(req, reply);
  const hash = tokenHash(token);
  store.endSession(hash, session.token.exp * 1000);
  hub.closeWhere(session.account.id, (s) => s.tokenHash === hash);
  return reply.code(204).send();
});

/**
 * True when `a` and `b` are the same credentials: the same user name and
 * password, or OAuth for the same user name. PLAIN and LOGIN are two ways to
 * send the same password. An OAuth access token is not a password and renews
 * by itself, so a new one alone does not count.
 */
function sameCredentials(a: Credentials, b: Credentials): boolean {
  const oauth = (c: Credentials) => c.mech === "XOAUTH2";
  return oauth(a) === oauth(b) && a.username === b.username && (a.password ?? null) === (b.password ?? null);
}

/**
 * The credentials sealed in `vault` of the account row `slug`, or null when
 * there are none or they can't be read (another VAULT_KEY, or sealed for
 * another row).
 */
async function unsealed(slug: string, vault: Buffer | null | undefined): Promise<Credentials | null> {
  if (!vault) return null;
  try {
    return await openCredentials(cfg.vaultKey, sealPlace.account(slug), vault);
  } catch {
    return null;
  }
}

// Checks of an account's stored password. A sign-in that succeeds with a
// password other than the stored one is answered at once and opens a check:
// the stored password is tried at the mail server until the server accepts or
// refuses it (auth/storedCheck.ts says when the attempts run).
// - Refused: the new password replaced it. The credential generation moves;
//   sessions made with the new password stay valid.
// - Accepted: both are valid (one app password per device). Nothing moves and
//   the stored password stays in place.
// While the check is open the row holds the new password (see
// store.openCredentialCheck) and only sessions made with it are served. Every
// other session of the account waits for the answer while an attempt is due
// within CHECK_WAIT_MS and is then judged, or is answered 503 with
// Retry-After; push subscriptions made before the check get nothing (see
// store.activePushSubscriptions). A sign-in with yet another password is
// treated the same way; a sign-in with the stored password is itself the
// answer "accepted"; a sign-in with the new password changes nothing. The
// attempts are the proxy's own logins (LoginLimiter.beginOwn), so no client's
// hold delays them. A check with no answer after CHECK_MAX_OPEN_MS counts as
// refused. The check is kept in the database, so a restart resumes it and
// holds the same sessions.

const TRY_AGAIN = "try again later";

/**
 * Null when a session made with credentials tagged `tag` may be served, or a
 * 503 while a check of the account's stored password is open and `tag` is not
 * the password that opened it.
 */
async function holdForCheck(account: AccountRow, tag: string | undefined): Promise<AuthOutcome | null> {
  if (!account.cred_check_tag || account.cred_check_tag === tag) return null;
  resumeCheck(account);
  const retryAfterSec = await checks.waitForAnswer(account.id);
  const now = store.getAccountById(account.id);
  if (!now?.cred_check_tag || now.cred_check_tag === tag) return null;
  return { ok: false, status: 503, retryAfterSec: retryAfterSec ?? 1, error: TRY_AGAIN };
}

/** Run the attempts of the row's open check, if they don't run yet (after a restart). */
function resumeCheck(row: AccountRow): void {
  if (!row.cred_check_tag) return;
  checks.open(row.id, {
    attempts: row.cred_check_attempts ?? 0,
    lastAt: row.cred_check_last ?? 0,
    openedAt: row.cred_check_since ?? 0,
  });
}

/** Record the answer to the row's open check; the row after it, or undefined when that check was closed already. */
function answerCheck(row: AccountRow, answer: "accepted" | "refused"): AccountRow | undefined {
  const answered = store.answerCredentialCheck(row.id, row.cred_check_since ?? 0, answer);
  if (!answered) return undefined;
  if (answer === "accepted" && row.cred_check_tag) confirmAlongside(row.id, row.cred_check_tag);
  checks.close(row.id);
  return answered;
}

/**
 * A check that had no answer for CHECK_MAX_OPEN_MS counts as refused: the new
 * password stays, sessions and subscriptions of the old one end, and a device
 * that still has a valid old password signs in again (which checks the new one).
 */
function expireCheck(accountId: number): void {
  const row = store.getAccountById(accountId);
  if (!row?.cred_check_tag) return;
  log.warn({ account: row.slug }, "stored password check had no answer for a day; the new password replaces it");
  answerCheck(row, "refused");
}

/** One attempt of the open check of an account's stored password. */
async function runCheckAttempt(accountId: number): Promise<CheckAttemptResult> {
  const row = store.getAccountById(accountId);
  if (!row?.cred_check_tag) return "answered";
  store.noteCheckAttempt(accountId, row.cred_check_since ?? 0);
  const checked = await unsealed(row.slug, row.cred_check_vault);
  // Stored credentials that can't be read can't be checked: the new ones replace them.
  if (!checked) {
    answerCheck(row, "refused");
    return "answered";
  }
  let provider: ProviderConfig;
  try {
    provider = resolveProvider(cfg, row.kind);
  } catch {
    return "unanswered";
  }
  // Not a password for this server: nothing to check, the new one replaces it.
  if (!mayUse(cfg, row.kind, checked, provider)) {
    answerCheck(row, "refused");
    return "answered";
  }
  // The proxy's own login with the password it holds: no client's address is
  // counted for it or can hold it; it has login slots of its own.
  const gate = await logins.beginOwn();
  if (!gate.ok) return "unanswered";
  let probe;
  try {
    probe = await openImap({ provider, creds: checked });
  } catch (e) {
    // Only a refusal of the credentials answers the check. A server that
    // can't be reached, or answers "try again later" (UNAVAILABLE,
    // CONTACTADMIN and the other codes isCredentialRefusal names), does not.
    if (!isCredentialRefusal(e)) {
      gate.finish("error");
      log.info({ account: row.slug, ...imapErrorDetails(e) }, "stored password check got no answer; trying again later");
      return "unanswered";
    }
    gate.finish("refused");
    answerCheck(row, "refused");
    return "answered";
  }
  gate.finish("accepted");
  const answered = answerCheck(row, "accepted");
  if (answered) pool.adopt(answered, probe);
  else probe.logout().catch(() => {});
  return "answered";
}

interface SignIn {
  slug: string;
  providerName: string;
  provider: ProviderConfig;
  creds: Credentials;
  /** `credentialTag` of `creds`. */
  tag: string;
  /** The connection that signed in. */
  probe: ImapFlow;
}

type SignInOutcome = { ok: true; account: AccountRow } | { ok: false; status: 503; retryAfterSec: number; error: string };

/**
 * Record what a successful sign-in proved; returns the row its session
 * belongs to, or a 503 while a check of another password is open.
 */
async function recordSignIn(s: SignIn, again = false): Promise<SignInOutcome> {
  const existing = store.getAccount(s.slug) ?? (await leftBehind(s));
  const vault = await sealCredentials(cfg.vaultKey, sealPlace.account(s.slug), tie(s.creds, s.provider));
  // The server was changed or removed while this sign-in ran: it proved
  // nothing about the new one.
  const outdated = (): boolean => {
    if (!isTied(cfg, s.providerName)) return false;
    try {
      return loginTargets(resolveProvider(cfg, s.providerName)) !== loginTargets(s.provider);
    } catch {
      return true;
    }
  };
  const retry: SignInOutcome = { ok: false, status: 503, retryAfterSec: 1, error: TRY_AGAIN };
  const save = (rotate: boolean): SignInOutcome => outdated() ? retry : ({
    ok: true,
    account: store.upsertAccount({
      slug: s.slug,
      kind: s.providerName,
      host: s.provider.imap.host,
      username: s.creds.username,
      vault,
      rotate,
      rotatedBy: rotate ? s.tag : null,
    }),
  });
  if (!existing) return save(false);
  if (!existing.vault.length || !hasLoginForServer(existing)) {
    // One sign-in at a time finds out what the account goes on with.
    const running = settling.get(existing.id);
    if (running) {
      await running;
      return again ? retry : recordSignIn(s, true);
    }
    const settled = settleAccount(existing, s.probe, outdated);
    settling.set(existing.id, settled);
    try {
      if (!(await settled)) return retry;
      // Push subscriptions that are left belong to this mailbox: no rotation.
      return save(false);
    } finally {
      settling.delete(existing.id);
    }
  }
  // The credentials the row holds: the stored ones, or during a check the
  // ones that opened it.
  const held = await unsealed(existing.slug, existing.vault);
  if (held && sameCredentials(held, s.creds)) return save(false);
  // Stored credentials that can't be read, or that the server refused
  // already, are replaced at once.
  if (!held || existing.cred_refused) return save(true);
  if (existing.cred_check_tag) {
    // The stored password while it is being checked: the server just
    // accepted it, which answers the check.
    const checked = await unsealed(existing.slug, existing.cred_check_vault);
    if (checked && sameCredentials(checked, s.creds)) answerCheck(existing, "accepted");
    else {
      // Another password: its session would depend on the answer, so it
      // waits for it like the account's other sessions.
      resumeCheck(existing);
      const retryAfterSec = await checks.waitForAnswer(existing.id);
      if (retryAfterSec !== null || again) return { ok: false, status: 503, retryAfterSec: retryAfterSec ?? 1, error: TRY_AGAIN };
    }
    return again ? { ok: false, status: 503, retryAfterSec: 1, error: TRY_AGAIN } : recordSignIn(s, true);
  }
  // Confirmed valid next to the stored one not long ago: no check again.
  if (bothValid(existing.id, s.tag)) return { ok: true, account: existing };
  if (outdated()) return retry;
  const since = Date.now();
  const opened = store.openCredentialCheck(existing.id, { vault, tag: s.tag, since });
  if (!opened) return again ? { ok: false, status: 503, retryAfterSec: 1, error: TRY_AGAIN } : recordSignIn(s, true);
  checks.open(opened.id, { openedAt: since });
  // Streams of the sessions the check holds end; they can open again once it has its answer.
  hub.closeWhere(opened.id, (session) => session.tag !== s.tag);
  return { ok: true, account: opened };
}

/**
 * The account this person has from a server that is no longer configured, now
 * given to the one they just signed in at: after moving from a providers file
 * to the page, or renaming a server in the file, everybody keeps what they
 * made. Only at the server that is there for the address, not one a caller
 * picked. The address alone doesn't say it is the same person: a server for
 * every address may ignore the domain. So its domain has to be listed for the
 * server, or the mailbox proven to be the same.
 */
async function leftBehind(s: SignIn): Promise<AccountRow | undefined> {
  if (!emailDomain(s.creds.username) || s.providerName.startsWith(DISCOVERED_PREFIX)) return undefined;
  if (resolveProviderName(cfg, { username: s.creds.username }) !== s.providerName) return undefined;
  const left = store.accountWithoutServer(s.creds.username, isConfigured);
  if (!left) return undefined;
  if (providerForEmail(cfg, s.creds.username) !== s.providerName) {
    const same = await isSameMailbox(s.probe, store, left.id);
    // Another sign-in may have been faster.
    const now = store.getAccount(s.slug);
    if (now || !same) return now;
    if (store.accountWithoutServer(s.creds.username, isConfigured)?.id !== left.id) return undefined;
  }
  log.info({ account: left.id, from: left.kind, to: s.providerName }, "an account without a mail server goes on at another one");
  store.moveAccount(left.id, { slug: s.slug, kind: s.providerName });
  return store.getAccountById(left.id);
}

const settling = new Map<number, Promise<boolean>>();

/**
 * The first sign-in at a mail server that changed. The account goes on with
 * its identities, signatures and folder order. What was read from the mailbox
 * before, uploads and push subscriptions stay too when it is still the same
 * mailbox, and are deleted when it isn't. False when the server changed again
 * meanwhile.
 */
async function settleAccount(row: AccountRow, probe: ImapFlow, outdated: () => boolean): Promise<boolean> {
  // Not erased yet: a login of an earlier version, for no server in particular.
  if (row.vault.length) store.forgetLogin(row.id, true);
  const same = !store.getAccountById(row.id)?.mail_moved || (await isSameMailbox(probe, store, row.id));
  if (outdated() || !store.getAccountById(row.id)) return false;
  forgetMailboxLists(row.id);
  store.settleAccount(row.id, !same);
  log.info({ account: row.id, sameMailbox: same }, "signed in again after the mail server's settings changed");
  return true;
}

function bothValid(accountId: number, tag: string): boolean {
  const until = confirmedAlongside.get(accountId)?.get(tag);
  return until !== undefined && until > Date.now();
}

function confirmAlongside(accountId: number, tag: string): void {
  const tags = confirmedAlongside.get(accountId) ?? new Map<string, number>();
  const now = Date.now();
  for (const [t, until] of tags) if (until <= now) tags.delete(t);
  tags.set(tag, now + CONFIRMED_ALONGSIDE_MS);
  confirmedAlongside.set(accountId, tags);
}

function tokenHash(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

/**
 * The account and token behind a Bearer token, or null when the token is
 * forged, expired, ended, or was issued under an older credential generation.
 */
function bearerSession(token: string): { account: AccountRow; token: SessionToken } | null {
  const sess = verifySession(cfg.sessionHmacKey, token);
  if (!sess) return null;
  const account = store.getAccount(sess.accountSlug);
  if (!account) return null;
  if (!generationValid(sessionGeneration(sess), sess.cf, account.cred_gen, account.cred_rotated_by)) return null;
  if (store.isSessionEnded(tokenHash(token)) || !hasLoginForServer(account)) return null;
  return { account, token: sess };
}

// Without PUBLIC_URL the redirect stays on the address the client asked at.
app.get("/.well-known/jmap", async (_req, reply) => {
  reply.redirect(`${cfg.publicUrlSet === false ? "" : cfg.publicUrl}/jmap/session`);
});

// A request a browser made (see fromBrowser) is offered Bearer only: web
// clients authenticate with a header, and the browser never shows its own
// password prompt for the proxy.
function send401(req: { headers: Record<string, string | string[] | undefined> }, reply: import("fastify").FastifyReply) {
  reply.header("WWW-Authenticate", fromBrowser(req.headers) ? 'Bearer realm="legacy-proxy"' : 'Basic realm="legacy-proxy", Bearer');
  return reply.code(401).send({ error: "unauthorized" });
}

function providerOf(account: AccountRow): ProviderConfig | undefined {
  try {
    return resolveProvider(cfg, account.kind);
  } catch {
    return undefined;
  }
}

// The RFC 9661 capability carries what the ManageSieve server announced. It
// is read in the background and kept per server: a session goes out without
// the capability rather than wait for a server that does not answer.
app.get("/jmap/session", async (req, reply) => {
  const account = await requireAccount(req, reply);
  if (!account) return reply;
  const provider = providerOf(account);
  // RFC 8620 §2: the session is never served from a cache.
  reply.header("Cache-Control", "no-cache, no-store, must-revalidate");
  return buildSession(cfg, store.installationId, account, provider, await sieveCapabilities(provider), publicUrlFor(cfg, req));
});

// `/jmap` requests being answered, per account.
const jmapRequestsInFlight = new Map<number, number>();

app.post("/jmap", async (req, reply) => {
  const account = await requireAccount(req, reply);
  if (!account) return reply;
  const env = req.body;
  if (!isRequestEnvelope(env)) return reply.code(400).send(NOT_REQUEST_PROBLEM);
  for (const cap of env.using) {
    if (!KNOWN_CAPABILITIES.has(cap)) {
      return reply.code(400).send({
        type: "urn:ietf:params:jmap:error:unknownCapability",
        status: 400,
        detail: `Unknown capability: ${String(cap)}`,
      });
    }
  }
  // RFC 8620 §3.6.1: a request over the account's maxConcurrentRequests is
  // refused before any method runs, so the client may replay it. Same answer
  // as Stalwart gives, which JMAP clients already back off and retry on.
  const running = jmapRequestsInFlight.get(account.id) ?? 0;
  if (running >= cfg.limits.maxConcurrentRequests) {
    return reply.code(400).send({
      type: "urn:ietf:params:jmap:error:limit",
      status: 400,
      limit: "maxConcurrentRequests",
      detail: `At most ${cfg.limits.maxConcurrentRequests} requests per account at a time`,
    });
  }
  jmapRequestsInFlight.set(account.id, running + 1);
  // Also when the client hangs up.
  reply.raw.once("close", requestBegins(account.id));
  try {
    const provider = providerOf(account);
    const out = await dispatch(env, {
      methods: makeLegacyMethods({ cfg, pool, store, account, dispatcher }),
      maxCallsInRequest: cfg.limits.maxCallsInRequest,
      maxObjectsInGet: cfg.limits.maxObjectsInGet,
      maxObjectsInSet: cfg.limits.maxObjectsInSet,
      sessionState: sessionState(store.installationId, account, provider, knownSieveCapabilities(provider)),
    });
    if (process.env.JMAP_DEBUG === "1") {
      log.info(
        { calls: env.methodCalls.map((c) => c[0]), responses: out.methodResponses },
        "jmap request",
      );
    }
    return out;
  } catch (e) {
    log.error({ err: (e as Error).message }, "jmap dispatch error");
    return reply.code(500).send({ error: "internal" });
  } finally {
    const left = (jmapRequestsInFlight.get(account.id) ?? 1) - 1;
    if (left > 0) jmapRequestsInFlight.set(account.id, left);
    else jmapRequestsInFlight.delete(account.id);
  }
});

// Parts above this cap stream straight through without being cached -- they
// are the ones streaming exists for, and holding one in memory to write it to
// SQLite would undo that. Total cap and TTL are the BLOB_CACHE_* settings.
const DOWNLOAD_CACHE_MAX_PART_BYTES = 2 * 1024 * 1024;

app.get<{ Params: { accountId: string; blobId: string; type: string; name: string } }>(
  "/jmap/download/:accountId/:blobId/:type/:name",
  async (req, reply) => {
    const account = await requireAccount(req, reply);
    if (!account) return reply;
    if (req.params.accountId !== String(account.id)) return reply.code(404).send({ error: "not found" });

    const { decodeBlobId, decodeEmailId } = await import("./mapping/ids.js");

    // RFC 8620 §6.2: clients pass a desired Content-Type via the {type} URL
    // template variable. Honor it (after a sanity check) so the test suite's
    // download-respects-type-param case passes — we don't trust user input
    // implicitly, just allow the small standard set used by JMAP clients. The
    // router has already decoded the segment; decoding it again would turn a
    // literal `%` into an error.
    const requestedType = req.params.type ?? "";
    const allowedType = /^[\w.+-]+\/[\w.+-]+$/.test(requestedType) ? requestedType : null;

    // Sieve scripts (RFC 9661) are read from the server, which must still
    // hold the body the blobId was given for.
    if (scriptNameFromBlobId(store, account.id, req.params.blobId) !== null) {
      const { provider, creds } = storedLogin(cfg, account);
      if (!provider.sieve) return reply.code(404).send({ error: "blob not found" });
      const body = await fetchScriptBlob({ account, provider, creds, store }, req.params.blobId);
      if (body === null) return reply.code(404).send({ error: "blob not found" });
      reply.header("Content-Type", allowedType ?? "application/sieve");
      reply.header("Content-Disposition", `attachment; filename="${encodeURIComponent(req.params.name)}"`);
      reply.header("X-Content-Type-Options", "nosniff");
      return reply.send(body);
    }

    // Uploaded blobs are served straight from SQLite. Email-backed blobs need
    // an IMAP fetch keyed by mailbox + UID + (optional) part id.
    if (req.params.blobId.startsWith("U")) {
      const upload = store.getUpload(req.params.blobId, account.id);
      if (!upload) return reply.code(404).send({ error: "upload not found" });
      reply.header("Content-Type", allowedType ?? upload.ctype);
      reply.header("Content-Disposition", `attachment; filename="${encodeURIComponent(req.params.name)}"`);
      reply.header("X-Content-Type-Options", "nosniff");
      return reply.send(upload.body);
    }

    let parsed;
    try {
      parsed = decodeBlobId(req.params.blobId);
    } catch {
      // RFC 8620 §6.2: a blob the client doesn't have access to (which from
      // their perspective includes "doesn't exist") returns 404. A
      // structurally-malformed blobId from a JMAP perspective is the same:
      // we don't have it.
      return reply.code(404).send({ error: "blob not found" });
    }
    let emailParts;
    try {
      emailParts = decodeEmailId(currentEmailId(store, account.id, parsed.emailId));
    } catch {
      return reply.code(404).send({ error: "blob not found" });
    }
    const mbox = store
      .prep(`SELECT id,name FROM mailbox WHERE id = ? AND account_id = ?`)
      .get(emailParts.mailboxIdx, account.id) as { id: number; name: string } | undefined;
    if (!mbox) return reply.code(404).send({ error: "mailbox gone" });

    // A blobId names an immutable (mailbox, uidvalidity, uid, part) tuple, so
    // a cached body is always current. Serving it here skips the IMAP round
    // trip *and* the mailbox lock entirely -- which is what makes re-opening a
    // message with inline images feel instant.
    const cachedBlob = store.getCachedBlob(req.params.blobId, account.id);
    if (cachedBlob) {
      reply.header("Content-Type", allowedType ?? cachedBlob.ctype ?? "application/octet-stream");
      reply.header("Content-Disposition", `attachment; filename="${encodeURIComponent(req.params.name)}"`);
      reply.header("X-Content-Type-Options", "nosniff");
      return reply.send(cachedBlob.body);
    }

    // Downloads can hold the socket for the duration of a large attachment;
    // the bulk connection keeps them from blocking interactive JMAP calls.
    //
    // Stream rather than buffer. Collecting the whole part first meant the
    // client saw no bytes until the entire IMAP transfer finished, so a 20 MB
    // attachment paid its full download time as time-to-first-byte and its
    // full size as proxy memory. Piping straight through overlaps the two
    // transfers and bounds what we hold.
    //
    // Both the pooled connection and the mailbox lock therefore outlive this
    // handler: they are given back when the body stream ends, not when the
    // route returns.
    const lease = await pool.acquire(account, "bulk");
    const client = lease.client;
    let lock;
    try {
      lock = await client.getMailboxLock(mbox.name);
    } catch (e) {
      // The folder can't be opened (deleted or renamed elsewhere, or refused).
      lease.release();
      log.warn({ mailbox: mbox.name, ...imapErrorDetails(e) }, "download: the folder could not be opened");
      return (e as { mailboxMissing?: boolean }).mailboxMissing
        ? reply.code(404).send({ error: "mailbox gone" })
        : reply.code(502).send({ error: "download failed" });
    }
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      lock.release();
      lease.release();
    };

    try {
      if (!isFolderOf(client, emailParts.uidvalidity)) {
        release();
        return reply.code(404).send({ error: "blob not found" });
      }
      const dl = await client.download(
        `${emailParts.uid}`,
        parsed.partId ?? undefined,
        { uid: true },
      );
      // imapflow answers `{}` rather than null when the FETCH came back
      // without the message or part (expunged, or the server could not
      // produce it), so check for the stream itself.
      if (!dl?.content) {
        release();
        log.warn(
          { mailbox: mbox.name, uid: emailParts.uid, partId: parsed.partId ?? null },
          "download: IMAP server returned no content",
        );
        return reply.code(404).send({ error: "blob not found" });
      }

      const contentType = parsed.partId
        ? dl.meta?.contentType ?? "application/octet-stream"
        : "message/rfc822";

      const source = dl.content as Readable;

      // Tee through a Transform rather than a "data" listener: attaching one
      // would switch the source to flowing mode immediately, and the compress
      // plugin's async onSend hook means fastify does not attach its pipe in
      // the same tick -- chunks emitted in between would be lost. A Transform
      // only pulls when the consumer pulls, so nothing can slip past.
      //
      // Small parts are collected on the way through and cached; once a part
      // grows past the cap we drop what we have and let the rest stream by,
      // which is the case streaming exists for in the first place.
      let collected: Buffer[] | null = [];
      let collectedBytes = 0;
      const tee = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          if (collected) {
            collectedBytes += chunk.length;
            if (collectedBytes > DOWNLOAD_CACHE_MAX_PART_BYTES) collected = null;
            else collected.push(chunk);
          }
          cb(null, chunk);
        },
      });

      pipeline(source, tee, (err) => {
        release();
        if (err) {
          // Either IMAP failed mid-literal or the HTTP client hung up while
          // the server was still writing one. Either way this connection is
          // parked mid-FETCH and no later command on it would parse, so drop
          // it; the pool dials a fresh one on the next request.
          log.warn({ err: err.message }, "download stream aborted; recycling connection");
          client.close();
          return;
        }
        if (!collected) return;
        try {
          store.putCachedBlob({
            id: req.params.blobId,
            accountId: account.id,
            ctype: contentType,
            body: Buffer.concat(collected),
            ttlMs: blobCacheLimits().ttlMs,
          });
          store.pruneBlobCache(blobCacheLimits().maxTotalBytes);
        } catch (cacheErr) {
          // Caching is best-effort; a failure here must not fail the download.
          log.warn({ err: (cacheErr as Error).message }, "blob cache write failed");
        }
      });

      reply.header("Content-Type", allowedType ?? contentType);
      reply.header("Content-Disposition", `attachment; filename="${encodeURIComponent(req.params.name)}"`);
      reply.header("X-Content-Type-Options", "nosniff");
      return reply.send(tee);
    } catch (e) {
      release();
      log.error(
        { mailbox: mbox.name, uid: emailParts.uid, partId: parsed.partId ?? null, ...imapErrorDetails(e) },
        "download error",
      );
      return reply.code(502).send({ error: "download failed" });
    }
  },
);

// Upload prune horizon: blobs not referenced within this many ms are GC-able.
// Long enough that a slow client can compose a draft, short enough to bound
// disk. 24h is the JMAP convention for "pending" uploads.
const UPLOAD_RETENTION_MS = 24 * 60 * 60_000;

// Fallback parser for non-JSON, non-text bodies (binary attachments, RFC822,
// images, etc.). Fastify's built-in JSON parser still wins for /jmap; this
// only matches Content-Types that have no other registered parser.
app.addContentTypeParser(
  "*",
  { parseAs: "buffer", bodyLimit: cfg.limits.maxSizeUpload },
  (_req, body, done) => done(null, body),
);

app.register(async (upload) => {
  // A .json or .txt file is kept byte for byte like any other: without the
  // built-in parsers, which decode the body, all types take the one above.
  upload.removeContentTypeParser(["application/json", "text/plain"]);

  upload.post<{ Params: { accountId: string } }>(
    "/jmap/upload/:accountId",
    { bodyLimit: cfg.limits.maxSizeUpload },
    async (req, reply) => {
      const account = await requireAccount(req, reply);
      if (!account) return reply;
      if (req.params.accountId !== String(account.id)) {
        return reply.code(404).send({ error: "not found" });
      }
      const ctype =
        (req.headers["content-type"] as string | undefined)?.split(";")[0]?.trim() ||
        "application/octet-stream";
      const body = req.body;
      if (!Buffer.isBuffer(body) || body.length === 0) return reply.code(400).send({ error: "empty body" });
      if (body.length > cfg.limits.maxSizeUpload) {
        return reply.code(413).send({ type: "tooLarge" });
      }
      // Opportunistic GC: cheap when the upload table is small, no-op when empty.
      // Runs first so expired uploads do not count against the account's budget.
      store.pruneUploads(UPLOAD_RETENTION_MS);
      if (store.uploadBytes(account.id) + body.length > cfg.limits.maxUploadStoragePerAccount) {
        return reply.code(413).send({
          type: "urn:ietf:params:jmap:error:limit",
          status: 413,
          limit: "maxUploadStoragePerAccount",
          detail: `Pending uploads are limited to ${cfg.limits.maxUploadStoragePerAccount} bytes per account; they expire 24 hours after upload.`,
        });
      }
      const blobId = "U" + crypto.randomUUID().replace(/-/g, "");
      store.putUpload({ id: blobId, accountId: account.id, ctype, body });
      return {
        accountId: String(account.id),
        blobId,
        type: ctype,
        size: body.length,
      };
    },
  );
});

app.get<{ Querystring: { types?: string; closeafter?: string; ping?: string } }>(
  "/jmap/eventsource",
  async (req, reply) => {
    const caller = await requireSession(req, reply);
    if (!caller) return reply;
    const { account, session } = caller;
    const origin = (req.headers["origin"] as string | undefined) ?? null;
    // Per RFC 8620 §7.3, `types=*` means all; an explicit comma-separated list
    // is a server-side filter. `closeafter=state` ends the stream after one
    // event (used by mobile clients on cellular). `ping` is the keepalive
    // interval, clamped so a bad client can't pin a connection at 1s.
    const rawTypes = req.query.types ?? "*";
    const types =
      rawTypes === "*" || rawTypes === ""
        ? null
        : rawTypes.split(",").map((s) => s.trim()).filter(Boolean);
    const closeAfter = req.query.closeafter === "state";
    const pingRaw = Number(req.query.ping ?? 30);
    const pingSec = Number.isFinite(pingRaw) ? Math.max(15, Math.min(pingRaw, 300)) : 30;
    // The stream ends with its session: on sign-out, when the password behind
    // it is replaced, and while a check holds the session.
    hub.add(account, reply, origin, { types, closeAfter, pingSec, session });
  },
);

// Validated Basic logins, by the credential tag of the decoded user name and
// password (see auth/basicCache.ts): five minutes valid, then kept a day as a
// sign that a client re-validating them signed in before. Bounded in size.
const basicCache = new BasicLoginCache();
// Basic logins in progress. A re-validation (credentials with a lapsed entry)
// is shared by every request with the same credentials, from any address: the
// hold on each address is checked before joining. A first login is shared
// only by requests from the same address.
const basicLogins = new Map<string, Promise<AuthOutcome>>();
// Re-validations running per account. A few at once cover the devices of one
// account; more are answered 503 with Retry-After, so one account can't fill
// the login slots kept for re-validations.
const revalidations = new Map<number, number>();
const MAX_REVALIDATIONS_PER_ACCOUNT = 3;

type AccountRow = import("./state/store.js").AccountRow;
type AuthOutcome =
  | { ok: true; account: AccountRow; session: StreamSession }
  // `waitMs`: for LoginLimiter.waitLikeRefusal, when the refusal comes from memory.
  | { ok: false; status: 401; waitMs?: number }
  | { ok: false; status: 429 | 503; retryAfterSec: number; error?: string };
const UNAUTHORIZED: AuthOutcome = { ok: false, status: 401 };

/** The caller's account and session, or null after answering 401, 429 or 503. */
async function requireSession(
  req: { headers: Record<string, string | string[] | undefined>; ip: string },
  reply: import("fastify").FastifyReply,
): Promise<{ account: AccountRow; session: StreamSession } | null> {
  const outcome = await authn(req);
  if (outcome.ok) return outcome;
  if (outcome.status === 401) {
    if (outcome.waitMs) await logins.waitLikeRefusal(outcome.waitMs, reply.raw);
    send401(req, reply);
  } else sendLimited(reply, outcome);
  return null;
}

/** The caller's account, or null after answering 401, 429 or 503. */
async function requireAccount(
  req: { headers: Record<string, string | string[] | undefined>; ip: string },
  reply: import("fastify").FastifyReply,
): Promise<AccountRow | null> {
  return (await requireSession(req, reply))?.account ?? null;
}

async function authn(req: {
  headers: Record<string, string | string[] | undefined>;
  ip: string;
}): Promise<AuthOutcome> {
  const h = req.headers["authorization"];
  if (typeof h !== "string") return UNAUTHORIZED;

  if (h.startsWith("Bearer ")) {
    const token = h.slice("Bearer ".length).trim();
    const first = bearerSession(token);
    if (!first) return UNAUTHORIZED;
    const held = await holdForCheck(first.account, first.token.cf);
    if (held) return held;
    const session = bearerSession(token);
    if (!session) return UNAUTHORIZED;
    return {
      ok: true,
      account: session.account,
      session: { gen: sessionGeneration(session.token), tag: session.token.cf, tokenHash: tokenHash(token) },
    };
  }

  if (h.startsWith("Basic ")) {
    const decoded = Buffer.from(h.slice("Basic ".length).trim(), "base64").toString("utf8");
    const colon = decoded.indexOf(":");
    if (colon < 1) return UNAUTHORIZED;
    const username = decoded.slice(0, colon);
    const password = decoded.slice(colon + 1);
    if (username.length > MAX_USERNAME_LENGTH || password.length > MAX_SECRET_LENGTH) return UNAUTHORIZED;
    // The hold on this address and user name comes first: a held pair gets
    // 429 whatever it sends, a header validated earlier or one whose login
    // is still running included. While only the address is held, a login
    // still valid in the cache is answered if this address signed in as that
    // user before: others may share the address.
    const held = logins.check(req.ip, username);
    if (held && !held.ok && !logins.validatedMayPass(req.ip, username)) return held;

    // The same credentials give the same key however the header spells them.
    // The lookup compares keyed tags, never passwords, so the time it takes
    // says nothing about how close a wrong password is.
    const tag = credentialTag(cfg.vaultKey, { mech: "PLAIN", username, password });
    const cached = basicCache.valid(tag);
    if (cached) {
      const before = store.getAccountById(cached.accountId);
      const held = before ? await holdForCheck(before, cached.tag) : null;
      if (held) return held;
      const account = store.getAccountById(cached.accountId);
      // A login validated under an older credential generation is asked again.
      if (account && generationValid(cached.gen, cached.tag, account.cred_gen, account.cred_rotated_by) && hasLoginForServer(account)) {
        logins.noteValidated(req.ip, username);
        return { ok: true, account, session: { gen: cached.gen, tag: cached.tag } };
      }
      basicCache.delete(tag);
    }
    if (held && !held.ok) {
      logins.noteWhileHeld(req.ip, username);
      return held;
    }
    // An entry left over from a validation that lapsed: this login re-validates
    // a signed-in client and takes a slot of the queue for those.
    const known = basicCache.lapsed(tag);
    const runningKey = known ? tag : `${tag}\n${req.ip}`;
    let running = basicLogins.get(runningKey);
    if (!running) {
      if (known) {
        const inFlight = revalidations.get(known.accountId) ?? 0;
        if (inFlight >= MAX_REVALIDATIONS_PER_ACCOUNT) {
          return { ok: false, status: 503, retryAfterSec: 1, error: "too many logins in progress" };
        }
        revalidations.set(known.accountId, inFlight + 1);
      }
      running = basicLogin(username, password, tag, req.ip, !!known, req.headers).finally(() => {
        basicLogins.delete(runningKey);
        if (!known) return;
        const left = (revalidations.get(known.accountId) ?? 1) - 1;
        if (left > 0) revalidations.set(known.accountId, left);
        else revalidations.delete(known.accountId);
      });
      basicLogins.set(runningKey, running);
    }
    const outcome = await running;
    if (outcome.ok) logins.noteValidated(req.ip, username);
    return outcome;
  }

  return UNAUTHORIZED;
}

/** A Basic login at the mail server; `tag` is the credentials' tag, which is also their cache key. */
async function basicLogin(
  username: string,
  password: string,
  tag: string,
  ip: string,
  known: boolean,
  headers: Record<string, string | string[] | undefined>,
): Promise<AuthOutcome> {
  if (bridgeSecretOffered(password)) return UNAUTHORIZED;

  const creds: Credentials = { mech: "PLAIN", username, password };

  const gate = await logins.begin(ip, username, { known, attempt: attemptOf(creds) });
  if (!gate.ok) return gate;
  const found = await admittedTo(gate, headers, username);
  if (!found) return UNAUTHORIZED;
  const { name: providerName, provider } = found;
  let probe;
  try {
    probe = await openImap({ provider, creds });
  } catch (e) {
    const refused = isCredentialRefusal(e);
    gate.finish(refused ? "refused" : "error");
    // Credentials the server refused are no longer ones the proxy knows.
    if (refused) basicCache.delete(tag);
    log.warn({ err: (e as Error).message, provider: providerName, username }, "basic-auth IMAP probe failed");
    return refused || !hasSecret(creds) ? UNAUTHORIZED : MAIL_SERVER_UNAVAILABLE;
  }
  gate.finish("accepted");
  keepDiscovered(found);
  const slug = `${providerName}:${username}`;
  const signedIn = await recordSignIn({ slug, providerName, provider, creds, tag, probe });
  if (!signedIn.ok) {
    probe.logout().catch(() => {});
    return signedIn;
  }
  const account = signedIn.account;
  // Keep the validated connection: the JMAP request this auth is for will
  // need one immediately.
  pool.adopt(account, probe);
  basicCache.set(tag, { accountId: account.id, gen: account.cred_gen, tag });
  return { ok: true, account, session: { gen: account.cred_gen, tag } };
}

// Checks of stored passwords that were still open when the proxy stopped go on
// where they left off.
for (const row of store.accountsWithOpenCheck()) resumeCheck(row);
app.addHook("onClose", async () => checks.closeAll());
// The server closes once its connections have, and an event stream never ends
// by itself. Changes still waiting to go out reach the streams first.
app.addHook("preClose", async () => {
  try {
    await dispatcher.flushAll();
  } finally {
    hub.closeAll();
  }
});

// Read before the first request, which can send again: only what the last run left.
const halfSent = store.listSending();
let stopFinishing = () => {};

const port = cfg.port;
app
  .listen({ port, host: process.env.LISTEN_HOST ?? "0.0.0.0" })
  .then(() => {
    log.info({ port, version: VERSION, ...(cfg.publicUrlSet === false ? {} : { publicUrl: cfg.publicUrl }) }, "legacy-proxy listening");
    if (pageOn) access.announceSetup();
    stopFinishing = finishSendingInTime({ store, pool }, halfSent);
  })
  .catch((e) => {
    log.fatal({ err: e }, "failed to listen");
    process.exit(1);
  });

// Connections still busy this long after the stop are cut, so that the rest of
// the shutdown fits into the 10 seconds Docker gives a container.
const CLOSE_WAIT_MS = 5_000;

const shutdown = async () => {
  log.info("shutting down");
  try {
    const cut = setTimeout(() => app.server.closeAllConnections(), CLOSE_WAIT_MS);
    await app.close();
    clearTimeout(cut);
    calendarWatcher.stop();
    stopFinishing();
    clearInterval(settingsTimer);
    clearInterval(orphanTimer);
    await idleManager.closeAll();
    // Best-effort flush so the burst of changes a user just made still reaches
    // any connected SSE / push relay before we exit.
    await dispatcher.flushAll();
    await pool.closeAll();
    store.close();
  } finally {
    process.exit(0);
  }
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.on("uncaughtException", (err) => {
  log.error({ err: err.message, stack: err.stack }, "uncaughtException - continuing");
});
process.on("unhandledRejection", (reason) => {
  log.error({ reason: String(reason) }, "unhandledRejection - continuing");
});

/**
 * The configuration, or exit 1 when a setting can't be used. The message says
 * which setting and what to write instead; a stack trace would only bury it.
 */
function loadConfigOrExit(): AppConfig {
  try {
    return loadConfig();
  } catch (e) {
    fs.writeSync(2, `legacy-proxy: ${(e as Error).message}\n`);
    process.exit(1);
  }
}

/** Reads a setting; one that can't be used stops the start with its message. */
function settingOrExit<T>(read: () => T): T {
  try {
    return read();
  } catch (e) {
    fs.writeSync(2, `legacy-proxy: ${(e as Error).message}\n`);
    process.exit(1);
  }
}

function onOff(name: string, otherwise: boolean): boolean {
  const value = (process.env[name] ?? "").trim().toLowerCase();
  if (value === "") return otherwise;
  if (["on", "true", "yes", "1"].includes(value)) return true;
  if (["off", "false", "no", "0"].includes(value)) return false;
  throw new Error(`${name}=${JSON.stringify(process.env[name])}: write on or off`);
}

/** A code in the container's log, on lines of its own so it stands out between the JSON lines. */
function printCode(code: string, use: CodeUse): void {
  if (log.level === "silent") return;
  const rule = "=".repeat(62);
  // With the token shared, Bulwark is in front and this port isn't published.
  const at =
    cfg.publicUrlSet !== false ? cfg.publicUrl : together ? "http://<address of Bulwark>" : `http://<this server>:${cfg.port}`;
  const lines =
    use === "held"
      ? ["Someone keeps entering wrong passwords on the proxy's page.", `To sign in anyway: ${at}${PAGE}/`, `Code to enter with your password: ${code}`]
      : [`${service.configured ? "Set an admin password (optional)" : "Set up the mail server"}: ${at}${PAGE}/`, `Setup code: ${code}`];
  fs.writeSync(1, `${rule}\n${lines.map((l) => `  ${l}\n`).join("")}${rule}\n`);
}

/** Opens a database; a VAULT_KEY that doesn't open it stops the start with its message, nothing changed. */
function openOrExit<T>(open: () => T): T {
  try {
    return open();
  } catch (e) {
    if ((e as Error).name !== "VaultKeyMismatch") throw e;
    fs.writeSync(2, `legacy-proxy: ${(e as Error).message}\n`);
    process.exit(1);
  }
}

export { app };
