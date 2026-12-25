import net from "node:net";
import nodemailer from "nodemailer";
import type { Credentials } from "../auth/credentials.js";
import { connectHost } from "../auth/discovery.js";
import { checkedConnection } from "../util/allowedAddress.js";
import { assertTransport, loginName, transportOf } from "../auth/providers.js";
import type { ProviderConfig } from "../util/config.js";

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
    envelope: { from: envelopeFrom, to: rcptTo },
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
