import net from "node:net";
import nodemailer from "nodemailer";
import SMTPConnection from "nodemailer/lib/smtp-connection/index.js";
import type { Credentials } from "../auth/credentials.js";
import { connectHost } from "../auth/discovery.js";
import { checkedConnection } from "../util/allowedAddress.js";
import { assertTransport, loginName, transportOf } from "../auth/providers.js";
import type { ProviderConfig } from "../util/config.js";
import { has8bit } from "../mapping/lineEnds.js";

export interface SubmitResult {
  messageId: string;
  envelope: { from: string; to: string[] };
  accepted: string[];
  rejected: string[];
  /** The server's reply to each address in `rejected`, in the same order. */
  rejectedReplies: string[];
  response: string;
}

export async function submit(opts: {
  provider: ProviderConfig;
  creds: Credentials;
  envelopeFrom: string;
  rcptTo: string[];
  raw: Buffer;
}): Promise<SubmitResult> {
  const { provider, creds, envelopeFrom, rcptTo, raw } = opts;
  const transport = await smtpTransport(provider, creds);
  const info = await transport.sendMail({
    raw,
    // Bytes above 127 only go to a server that takes them (RFC 6152) when the
    // envelope announces them. nodemailer does where the server offers it.
    envelope: { from: envelopeFrom, to: rcptTo, ...(has8bit(raw) ? { use8BitMime: true } : {}) },
  });
  // Missing in the type package.
  const { rejectedErrors } = info as { rejectedErrors?: { response?: string }[] };

  return {
    messageId: info.messageId,
    envelope: { from: envelopeFrom, to: rcptTo },
    accepted: info.accepted as string[],
    rejected: info.rejected as string[],
    rejectedReplies: (info.rejected as string[]).map((_, i) => rejectedErrors?.[i]?.response ?? ""),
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

/**
 * nodemailer sends a message to whichever recipients the server accepts. Here
 * the message is only handed over when it accepts all of them, or when
 * `mayMiss` lets the refused ones go.
 */
class AllOrNobody extends SMTPConnection {
  mayMiss: (reply: string) => boolean = () => false;
  /** The server was given the message, or part of it. */
  handedOver = false;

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

  _actionDATA(reply: string, callback: (err: Error | null, info?: unknown) => void): void {
    if (/^[23]/.test(reply)) this.handedOver = true;
    base._actionDATA.call(this, reply, callback);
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
