// A stored login belongs to the mail server it was accepted at. The page and
// the admin API can change a server's settings while accounts hold logins for
// it, and discovery can find other servers for a domain. So each login is
// sealed together with the places it may be sent to, and is read back only
// with the settings that name the same places. Whoever changes the settings
// gets no stored password with it, whatever is running at that moment.
//
// Servers of a providers file are left out: the operator edits that file and
// restarts, and stored logins go where it says, as they always did.

import crypto from "node:crypto";
import type { AppConfig, DavConfig, ProviderConfig } from "../util/config.js";
import type { AccountRow } from "../state/store.js";
import { openAccountCredentials, type Credentials } from "./credentials.js";
import { DISCOVERED_PREFIX, resolveProvider, transportOf, type ProviderService, type TransportEntry } from "./providers.js";

/** The login was made for other settings than the server has now. */
export class LoginForOtherServer extends Error {
  override name = "LoginForOtherServer";
  constructor() {
    super("the mail server's settings changed; sign in again");
  }
}

/** One place a login is sent to. */
interface Target {
  service: ProviderService;
  host: string;
  port: number;
  /** 2: TLS from the start, 1: STARTTLS, 0: in clear. */
  encryption: number;
  path: string;
}

function targets(p: ProviderConfig): Target[] {
  const target = (service: ProviderService, e: TransportEntry | null | undefined, path = ""): Target[] => {
    if (!e) return [];
    const { secure, starttls } = transportOf(service, e);
    return [{ service, host: e.host.toLowerCase(), port: e.port, encryption: secure ? 2 : starttls ? 1 : 0, path }];
  };
  const dav = (service: "carddav" | "caldav", d: DavConfig | null | undefined) =>
    target(service, d, d?.principalPath ?? d?.basePath ?? `/.well-known/${service}`);
  return [...target("imap", p.imap), ...target("smtp", p.smtp), ...target("sieve", p.sieve), ...dav("carddav", p.carddav), ...dav("caldav", p.caldav)];
}

/** Whether mail is read from another IMAP server or port. */
export function mailMoved(before: ProviderConfig, after: ProviderConfig): boolean {
  const imap = (p: ProviderConfig) => targets(p).find((t) => t.service === "imap");
  const [was, is] = [imap(before), imap(after)];
  return was?.host !== is?.host || was?.port !== is?.port;
}

/** A short name for everywhere `p` sends a login to. */
export function loginTargets(p: ProviderConfig): string {
  return crypto.createHash("sha256").update(JSON.stringify(targets(p).map((t) => Object.values(t)))).digest("base64url").slice(0, 22);
}

/**
 * Whether a login accepted under `before` must not be used under `after`:
 * some service would send it to another host, port or path, with weaker
 * encryption, or is new. What stays allowed is less than before: a service
 * turned off, or better encryption at the same place. The domains and the
 * form of the login name don't change where it goes.
 */
export function mustSignInAgain(before: ProviderConfig, after: ProviderConfig): boolean {
  const old = targets(before);
  return targets(after).some((t) => {
    const was = old.find((o) => o.service === t.service);
    return !was || was.host !== t.host || was.port !== t.port || was.path !== t.path || t.encryption < was.encryption;
  });
}

/** Whether logins of the provider `kind` are tied to its settings (see above). */
export function isTied(cfg: AppConfig, kind: string): boolean {
  return kind.startsWith(DISCOVERED_PREFIX) || cfg.providersFile === null;
}

/** `creds` with the places they were accepted at, as they are sealed. */
export function tie(creds: Credentials, provider: ProviderConfig): Credentials {
  return { ...creds, server: loginTargets(provider) };
}

/** Whether `creds` may be used with `provider`, the server `kind` has now. */
export function mayUse(cfg: AppConfig, kind: string, creds: Credentials, provider: ProviderConfig): boolean {
  return !isTied(cfg, kind) || creds.server === loginTargets(provider);
}

/**
 * The account's server and its stored login, always as a pair: read together,
 * and refused with {@link LoginForOtherServer} when they don't belong
 * together. Everything that signs in with a stored login gets it here.
 */
export function storedLogin(cfg: AppConfig, row: Pick<AccountRow, "slug" | "kind" | "vault">): { provider: ProviderConfig; creds: Credentials } {
  const provider = resolveProvider(cfg, row.kind);
  // Erased, because it was for another server (store.forgetLogin).
  if (!row.vault.length) throw new LoginForOtherServer();
  const creds = openAccountCredentials(cfg.vaultKey, row);
  if (!mayUse(cfg, row.kind, creds, provider)) throw new LoginForOtherServer();
  return { provider, creds };
}
