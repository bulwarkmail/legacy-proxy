import net from "node:net";
import { domainToASCII } from "node:url";
import nodemailer from "nodemailer";
import MimeNode from "nodemailer/lib/mime-node/index.js";
import SMTPConnection from "nodemailer/lib/smtp-connection/index.js";
import type { Credentials } from "../auth/credentials.js";
import { connectHost } from "../auth/discovery.js";
import { checkedConnection } from "../util/allowedAddress.js";
import { assertTransport, loginName, transportOf } from "../auth/providers.js";
import type { ProviderConfig } from "../util/config.js";
import { has8bit } from "../mapping/lineEnds.js";
import { isPlainAddress, sameMailbox } from "../mapping/buildMime.js";
import { JmapError } from "../jmap/errors.js";

export interface SubmitResult {
  messageId: string;
  envelope: { from: string; to: string[] };
  accepted: string[];
  /** Those of the recipients the server refused, as they were given. */
  rejected: string[];
  /** The server's reply to each address in `rejected`, in the same order. */
  rejectedReplies: string[];
  response: string;
}

/** The address without the quotes its local part can be written in. */
const unquoted = (address: string) =>
  address.replace(/^"(.*)"(?=@[^@]*$)/s, (_, local: string) => local.replace(/\\(.)/gs, "$1"));

const reader = new MimeNode("text/plain");

/**
 * The address as nodemailer writes it into an envelope, or null when no mail
 * can go to it: nodemailer leaves out an address it can't read, says nothing,
 * and sends to the others. Which ones those are differs between its versions,
 * so it is asked instead of a list of rules. Only a domain in Unicode that
 * has no ASCII form is refused whatever it says.
 */
export function envelopeAddress(address: string): string | null {
  if (!isPlainAddress(address)) return null;
  const domain = address.slice(address.indexOf("@") + 1);
  if (/[^\x00-\x7f]/.test(domain) && !domainToASCII(domain)) return null;
  const [read, ...more] = reader.setEnvelope({ to: [address] }).getEnvelope().to;
  return read && more.length === 0 && sameMailbox(unquoted(read), address) ? read : null;
}

// The refused entries as given, quoted so that spaces, commas and control
// characters show; at most ten, so the description stays readable.
function nameList(entries: string[]): string {
  const shown = entries.slice(0, 10).map((e) => JSON.stringify(e)).join(", ");
  return entries.length > 10 ? `${shown} and ${entries.length - 10} more` : shown;
}

/** invalidRecipients naming each refused entry as given, in the property and the description. */
export function refuseRecipients(invalid: string[]): never {
  const what = invalid.length === 1 ? "this recipient is" : "these recipients are";
  throw new JmapError("invalidRecipients", `${what} not a plain email address: ${nameList(invalid)}`, {
    invalidRecipients: invalid,
  });
}

/** forbiddenMailFrom naming the refused sender as given. */
export function refuseMailFrom(from: string): never {
  throw new JmapError("forbiddenMailFrom", `the sender is not a plain email address: ${nameList([from])}`, {
    mailFrom: from,
  });
}

/** Refuses an envelope with an address no mail can go to or from. Space around one doesn't count. */
export function checkEnvelope(from: string, to: string[]): void {
  const invalid = to.filter((a) => envelopeAddress(a.trim()) === null);
  if (invalid.length > 0) refuseRecipients(invalid);
  if (envelopeAddress(from.trim()) === null) refuseMailFrom(from);
}

export async function submit(opts: {
  provider: ProviderConfig;
  creds: Credentials;
  envelopeFrom: string;
  rcptTo: string[];
  raw: Buffer;
}): Promise<SubmitResult> {
  const { provider, creds, envelopeFrom, rcptTo, raw } = opts;
  checkEnvelope(envelopeFrom, rcptTo);
  const transport = await smtpTransport(provider, creds);
  // Bytes above 127 only go to a server that takes them (RFC 6152) when the
  // envelope announces them. nodemailer does where the server offers it.
  // Normalize addresses through MimeNode (punycode, lowercase domain, quotes),
  // matching what transport.sendMail sends on the wire.
  const envelope = {
    from: envelopeAddress(envelopeFrom) ?? envelopeFrom,
    to: rcptTo.map((a) => envelopeAddress(a) ?? a),
    ...(has8bit(raw) ? { use8BitMime: true } : {}),
  };
  const transporter = (transport as unknown as {
    transporter?: {
      options: SMTPConnection.Options;
      getSocket?: (options: unknown, done: (err: Error | null, opened?: { connection: net.Socket } | false) => void) => void;
      getAuth?: (options: object) => SMTPConnection.Credentials | false;
    };
  }).transporter;
  let info: {
    messageId?: string;
    accepted: unknown[];
    rejected: unknown[];
    rejectedErrors?: { response?: string }[];
    response: string;
  };
  if (typeof transporter?.getSocket === "function" && typeof transporter?.getAuth === "function") {
    let connection: HandedOverConnection | undefined;
    try {
      info = await new Promise((resolve, reject) => {
        transporter.getSocket!(transporter.options, (err, opened) => {
          if (err) return reject(err);
          const smtp = (connection = new HandedOverConnection({ ...transporter.options, ...(opened || {}) }));
          smtp.once("error", reject);
          smtp.once("end", () => reject(new Error("the mail server closed the connection")));
          const send = () =>
            smtp.send(envelope, raw, (e, res) => {
              if (e) reject(e);
              else resolve(res as unknown as typeof info);
            });
          smtp.connect((e) => {
            if (e) return reject(e);
            const auth = transporter.getAuth!({});
            if (auth && (smtp as unknown as { allowsAuth: boolean }).allowsAuth) smtp.login(auth, (e2) => (e2 ? reject(e2) : send()));
            else send();
          });
        });
      });
    } catch (e) {
      const smtpErr = e as { responseCode?: number; code?: string };
      if (connection?.handedOver && !smtpErr.responseCode && smtpErr.code !== "EENVELOPE") {
        throw new JmapError(
          "serverPartialFail",
          "the connection to the mail server was lost while sending; the message may have been sent",
        );
      }
      throw e;
    } finally {
      connection?.close();
    }
  } else {
    info = await transport.sendMail({ raw, envelope });
  }
  // Missing in the type package.
  const { rejectedErrors } = info;
  // nodemailer names them as it wrote them.
  const refused = info.rejected as string[];
  const refusal = (address: string) => refused.indexOf(envelopeAddress(address) ?? address);
  const rejected = refused.length ? rcptTo.filter((a) => refusal(a) >= 0) : [];

  return {
    messageId: info.messageId ?? "",
    envelope: { from: envelopeFrom, to: rcptTo },
    accepted: info.accepted as string[],
    rejected,
    rejectedReplies: rejected.map((a) => rejectedErrors?.[refusal(a)]?.response ?? ""),
    response: info.response,
  };
}

/** Why a message for all of its recipients didn't go out. */
export class NotSentError extends Error {
  constructor(
    message: string,
    /** The connection broke after the message was handed over: the server may have taken it. */
    readonly uncertain: boolean,
    /** Recipients the server refused, with its replies. */
    readonly refused: { email: string; reply: string }[] = [],
    /** What the server said to the sign-in, the sender or the message. */
    readonly reply: string | null = null,
  ) {
    super(message);
  }
}

/** The parts of nodemailer's connection AllOrNobody works with; its types leave them out. */
interface ConnectionInternals {
  _envelope: { rcptQueue: string[]; accepted: string[]; rejected: string[]; rejectedErrors: { recipient?: string; response?: string }[] };
  _recipientQueue: string[];
  _actionRCPT(reply: string, callback: (err: Error | null, info?: unknown) => void): void;
  _actionDATA(reply: string, callback: (err: Error | null, info?: unknown) => void): void;
}
// A calendar change waits for its messages, and the webmail waits 30 seconds
// for the answer to the change. A server that stops answering has to end that
// sooner, or nobody learns why it wasn't saved.
const PATIENCE = { connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 20_000 };
let patience = PATIENCE;
/** For tests. */
export function setPatience(ms: number | null): void {
  patience = ms === null ? PATIENCE : { connectionTimeout: ms, greetingTimeout: ms, socketTimeout: ms };
}

const base = SMTPConnection.prototype as unknown as ConnectionInternals;

/** Tracks whether DATA was accepted (354) so a subsequent drop is known to be uncertain. */
class HandedOverConnection extends SMTPConnection {
  /** The server was given the message, or part of it. */
  handedOver = false;

  _actionDATA(reply: string, callback: (err: Error | null, info?: unknown) => void): void {
    if (/^[23]/.test(reply)) this.handedOver = true;
    base._actionDATA.call(this, reply, callback);
  }
}

/**
 * nodemailer sends a message to whichever recipients the server accepts. Here
 * the message is only handed over when it accepts all of them, or when
 * `mayMiss` lets the refused ones go.
 */
class AllOrNobody extends HandedOverConnection {
  mayMiss: (reply: string) => boolean = () => false;

  _actionRCPT(reply: string, callback: (err: Error | null, info?: unknown) => void): void {
    const me = this as unknown as ConnectionInternals;
    const { rcptQueue, rejectedErrors } = me._envelope;
    if (rcptQueue.length > 0 || me._recipientQueue.length > 1) return base._actionRCPT.call(this, reply, callback);
    const refused = rejectedErrors.map((e) => ({ email: e.recipient ?? "", reply: e.response ?? "" }));
    if (!reply.startsWith("2")) refused.push({ email: me._recipientQueue[0] ?? "", reply });
    if (refused.every((r) => this.mayMiss(r.reply))) {
      return base._actionRCPT.call(this, reply, callback);
    }
    callback(new NotSentError("the mail server refused a recipient", false, refused));
  }
}

const refusedIn = (x: unknown) =>
  ((x as { rejectedErrors?: { recipient?: string; response?: string }[] }).rejectedErrors ?? []).map((r) => ({ email: r.recipient ?? "", reply: r.response ?? "" }));

/**
 * Sends one message to all of `rcptTo` or to nobody. Recipients whose refusal
 * passes `mayMiss` are left out and named in `missed`; when that leaves nobody,
 * nothing is sent and that is no error. Throws NotSentError otherwise.
 */
export async function submitToAll(opts: {
  provider: ProviderConfig;
  creds: Credentials;
  envelopeFrom: string;
  rcptTo: string[];
  raw: Buffer;
  mayMiss?: (reply: string) => boolean;
}): Promise<{ sentTo: number; missed: { email: string; reply: string }[] }> {
  checkEnvelope(opts.envelopeFrom, opts.rcptTo);
  // The transport's own settings and sign-in, with another connection class.
  const transport = (await smtpTransport(opts.provider, opts.creds)).transporter as unknown as {
    options: SMTPConnection.Options;
    getSocket(options: unknown, done: (err: Error | null, opened?: { connection: net.Socket } | false) => void): void;
    getAuth(options: object): SMTPConnection.Credentials | false;
  };
  let connection: AllOrNobody | undefined;
  try {
    return await new Promise((resolve, reject) => {
      transport.getSocket(transport.options, (err, opened) => {
        if (err) return reject(err);
        const smtp = (connection = new AllOrNobody({ ...transport.options, ...patience, ...(opened || {}) }));
        smtp.mayMiss = opts.mayMiss ?? smtp.mayMiss;
        smtp.once("error", reject);
        smtp.once("end", () => reject(new Error("the mail server closed the connection")));
        const send = () =>
          smtp.send({ from: opts.envelopeFrom, to: opts.rcptTo }, opts.raw, (e, info) => {
            if (e) reject(e);
            else resolve({ sentTo: info.accepted.length, missed: refusedIn(info) });
          });
        smtp.connect((e) => {
          if (e) return reject(e);
          const auth = transport.getAuth({});
          if (auth && (smtp as unknown as { allowsAuth: boolean }).allowsAuth) smtp.login(auth, (e2) => (e2 ? reject(e2) : send()));
          else send();
        });
      });
    });
  } catch (e) {
    if (e instanceof NotSentError) throw e;
    const { response, responseCode } = e as { response?: string; responseCode?: number };
    const refused = refusedIn(e);
    if (refused.length && opts.mayMiss && refused.every((r) => opts.mayMiss!(r.reply))) return { sentTo: 0, missed: refused };
    throw new NotSentError((e as Error).message, !!connection?.handedOver && !responseCode, refused, (responseCode && response) || null);
  } finally {
    connection?.close();
  }
}

/** Signs in to the submission server and disconnects, for the connection test. Sends no mail. */
export async function testSmtpSignIn(provider: ProviderConfig, creds: Credentials): Promise<void> {
  const transport = await smtpTransport(provider, creds);
  try {
    await transport.verify();
  } finally {
    transport.close();
  }
}

async function smtpTransport(provider: ProviderConfig, creds: Credentials) {
  // A plain connection is used only where the provider entry allows it; with
  // `starttls` nodemailer refuses to authenticate unless the upgrade happened.
  assertTransport("smtp", provider.smtp);
  const { secure, starttls } = transportOf("smtp", provider.smtp);
  const target = await connectHost(provider, provider.smtp);
  const user = loginName(provider.smtp, creds.username);
  const { host, port, checked } = provider.smtp;
  return nodemailer.createTransport({
    ...(checked ? { getSocket: checkedSocket(host, port) } : {}),
    host: target.host,
    ...(target.servername ? { servername: target.servername } : {}),
    port: provider.smtp.port,
    secure,
    requireTLS: starttls,
    // The message is always the bytes built here, never a file or URL.
    disableFileAccess: true,
    disableUrlAccess: true,
    auth: creds.mech === "XOAUTH2" && creds.accessToken
      ? { type: "OAuth2", user, accessToken: creds.accessToken }
      : { user, pass: creds.password ?? "" },
  });
}

const CONNECT_TIMEOUT_MS = 30_000;

/** Opens the connection for nodemailer, which has no lookup option; it adds TLS on top itself. */
function checkedSocket(host: string, port: number) {
  return (_options: unknown, done: (err: Error | null, opened?: { connection: net.Socket }) => void): void => {
    let socket: net.Socket;
    try {
      socket = net.connect({ host, port, ...checkedConnection(host) });
    } catch (e) {
      return done(e as Error);
    }
    const failed = (e: Error) => {
      socket.destroy();
      done(Object.assign(e, { command: "CONN" }));
    };
    const late = setTimeout(() => socket.destroy(Object.assign(new Error("connection timed out"), { code: "ETIMEDOUT" })), CONNECT_TIMEOUT_MS);
    socket.once("error", failed);
    socket.once("close", () => clearTimeout(late));
    socket.once("connect", () => {
      clearTimeout(late);
      socket.off("error", failed);
      done(null, { connection: socket });
    });
  };
}
