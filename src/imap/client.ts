import { ImapFlow } from "imapflow";
import type { Credentials } from "../auth/credentials.js";
import { connectHost } from "../auth/discovery.js";
import { checkedConnection } from "../util/allowedAddress.js";
import { assertTransport, loginName, transportOf } from "../auth/providers.js";
import type { ProviderConfig } from "../util/config.js";
import { log } from "../util/log.js";
import "./encodedWords.js";
import { trimAnswer, type Answer } from "./trimAnswer.js";

export interface ImapConnOpts {
  provider: ProviderConfig;
  creds: Credentials;
}

const MB = 1024 * 1024;

/**
 * How much one answer of the server may hold until it has accepted the login:
 * a greeting, its capabilities and namespaces, a few kB with any server.
 */
const SIGN_IN_LIMITS = { maxLineLength: MB / 4, maxLiteralSize: MB / 4, maxResponseSize: MB / 2 };

/**
 * The same for the mailbox. A line is the longest for the search result of a
 * whole folder (8 MB for a million messages) or for a mail with thousands of
 * recipients; a literal is a whole mail or one of its parts, and mail servers
 * take up to 150 MB. One answer past these ends the connection, so they are
 * well above what a mail can reach.
 */
const MAIL_LIMITS = { maxLineLength: 64 * MB, maxLiteralSize: 256 * MB, maxResponseSize: 384 * MB };

export async function openImap(opts: ImapConnOpts): Promise<ImapFlow> {
  const { provider, creds } = opts;
  let auth: { user: string; pass?: string; accessToken?: string };
  const user = loginName(provider.imap, creds.username);
  if (creds.mech === "XOAUTH2" && creds.accessToken) {
    auth = { user, accessToken: creds.accessToken };
  } else if (creds.password) {
    auth = { user, pass: creds.password };
  } else {
    throw new Error("openImap: no credentials supplied");
  }
  // Refuse a plain connection the provider entry does not allow, and make
  // STARTTLS a requirement when the entry asks for it: imapflow then fails the
  // connect, before any credential is sent, if the server does not offer it.
  assertTransport("imap", provider.imap);
  const { secure, starttls } = transportOf("imap", provider.imap);
  const target = await connectHost(provider, provider.imap);
  const client = new ImapFlow({
    host: target.host,
    ...(target.servername ? { servername: target.servername } : {}),
    port: provider.imap.port,
    secure,
    ...(starttls ? { doSTARTTLS: true } : {}),
    // Handed to net.connect and tls.connect as it is.
    ...(provider.imap.checked ? { tls: checkedConnection(provider.imap.host) as object } : {}),
    auth,
    logger: imapflowLogger,
    ...SIGN_IN_LIMITS,
  });
  // imapflow reports a socket timeout or reset as an 'error' event, and an
  // EventEmitter with no listener throws it from a timer: an uncaught
  // exception with no frame of ours in it (#25). The pool and the IDLE worker
  // add listeners that act on the error; this one only keeps every client,
  // the short-lived auth probes included, from having none.
  client.on("error", (err: unknown) => {
    log.debug({ host: provider.imap.host, ...imapErrorDetails(err) }, "imap connection error");
  });
  await client.connect();
  // imapflow has the limits in one place for the whole connection, its reader.
  const { streamer } = client as unknown as { streamer?: { push(answer: Answer | null, ...rest: unknown[]): boolean } };
  if (streamer) {
    const push = streamer.push.bind(streamer);
    Object.assign(streamer, MAIL_LIMITS, { push: (answer: Answer | null, ...rest: unknown[]) => push(answer && trimAnswer(answer), ...rest) });
  }
  log.debug({ host: provider.imap.host, mech: creds.mech }, "imap connected");
  return client;
}

// imapflow reports a failed MOVE or COPY only by returning false and logging
// the error. Keep its warnings so the server's NO text reaches our log; the
// rest of its logging stays off, as before.
const imapflowLogger = {
  debug: () => {},
  info: () => {},
  error: () => {},
  warn: (obj: { msg?: string; err?: unknown; cid?: string }) =>
    log.warn({ cid: obj?.cid, ...(obj?.err ? imapErrorDetails(obj.err) : {}) }, obj?.msg ?? "imap command failed"),
};

export async function withMailbox<T>(
  client: ImapFlow,
  path: string,
  fn: (lock: { release: () => void }) => Promise<T>,
): Promise<T> {
  const lock = await client.getMailboxLock(path);
  try {
    return await fn({ release: () => lock.release() });
  } finally {
    lock.release();
  }
}

/**
 * Whether the open folder still is the one a message id was made in. A folder
 * that was deleted and created again under its name, or migrated, has another
 * UIDVALIDITY, and its UIDs name other messages. An id made without knowing
 * the UIDVALIDITY holds 0 and is taken as it is.
 */
export function isFolderOf(client: ImapFlow, uidvalidity: number): boolean {
  const live = client.mailbox && typeof client.mailbox === "object" ? client.mailbox.uidValidity : undefined;
  return uidvalidity === 0 || live === undefined || Number(live) === uidvalidity;
}

// Extensions RFC 9051 (IMAP4rev2) folds into the base protocol (Appendix E).
const IMAP4REV2_FOLDED = new Set([
  "ENABLE",
  "ESEARCH",
  "IDLE",
  "LIST-EXTENDED",
  "LIST-STATUS",
  "LITERAL-",
  "MOVE",
  "NAMESPACE",
  "SASL-IR",
  "SEARCHRES",
  "SPECIAL-USE",
  "STATUS=SIZE",
  "UIDPLUS",
  "UNSELECT",
]);

/**
 * Whether the open IMAP session supports an extension, either by its own
 * capability token or because RFC 9051 (IMAP4rev2) folds it into the base
 * protocol.
 */
export function hasImapCapability(client: ImapFlow, capability: string): boolean {
  const caps = client.capabilities;
  if (caps?.has(capability)) return true;
  if (!IMAP4REV2_FOLDED.has(capability)) return false;
  const enabled = (client as unknown as { enabled?: Set<string> }).enabled;
  return enabled?.has("IMAP4REV2") === true || (caps?.has("IMAP4rev2") === true && !caps?.has("IMAP4rev1"));
}

// Response codes (RFC 5530) a server gives to a login it cannot serve right
// now. imapflow flags every NO to LOGIN/AUTHENTICATE as an authentication
// failure; these mean "try again later", not "wrong credentials". Stalwart
// answers a store error during the login with CONTACTADMIN.
const TEMPORARY_LOGIN_CODES = new Set(["UNAVAILABLE", "SERVERBUG", "INUSE", "LIMIT", "CONTACTADMIN"]);

/**
 * True when the mail server refused the credentials themselves, as opposed to
 * a connection that failed or a server that asks to try again later.
 */
export function isCredentialRefusal(e: unknown): boolean {
  const err = e as { authenticationFailed?: unknown; serverResponseCode?: unknown } | null;
  if (!err || err.authenticationFailed !== true) return false;
  const code = typeof err.serverResponseCode === "string" ? err.serverResponseCode.toUpperCase() : "";
  return !TEMPORARY_LOGIN_CODES.has(code);
}

// The server's side of a failed IMAP command. imapflow puts the tagged NO/BAD
// text on the error object; without it the log only says "Command failed".
export function imapErrorDetails(e: unknown): Record<string, unknown> {
  const err = e as {
    message?: string;
    responseText?: string;
    responseStatus?: string;
    serverResponseCode?: string;
    code?: string;
  };
  return {
    err: err?.message ?? String(e),
    responseStatus: err?.responseStatus,
    responseText: err?.responseText,
    serverResponseCode: err?.serverResponseCode,
    code: err?.code,
  };
}
