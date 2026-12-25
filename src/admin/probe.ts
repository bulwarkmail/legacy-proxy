// Asks one service of a mail server whether it is there, without a login:
// connect, encryption, greeting, and what sign-in it offers. Every failure is
// a Problem that says what to change. Nothing a server sends that isn't the
// expected protocol is passed on. The connections check their address and try
// every one of a name (util/allowedAddress.ts).

import net from "node:net";
import tls from "node:tls";
import type { ProviderService } from "../auth/providers.js";
import { checkedConnection, isBlockedAddress, resolveHost, type Resolve } from "../util/allowedAddress.js";
import { connectionProblem, Problem } from "./problems.js";
import type { ServiceSettings } from "./servers.js";

export const PROBE_TIMEOUT_MS = 8_000;
const MAX_BYTES = 64 * 1024;

/** The addresses of `host`; a Problem when there are none or one is of the kind the proxy never contacts. */
export async function addressesOf(host: string, resolve: Resolve = resolveHost): Promise<string[]> {
  let answers: { address: string; family: number }[];
  try {
    answers = await inTime(resolve(host), 5_000, () => new Problem("dns", { host }));
  } catch (e) {
    throw e instanceof Problem ? e : new Problem("dns", { host });
  }
  if (!answers.length) throw new Problem("dns", { host });
  if (answers.some((a) => isBlockedAddress(a.address))) throw new Problem("address_blocked", { host });
  return answers.map((a) => a.address);
}

export function inTime<T>(p: Promise<T>, ms: number, late: () => Error): Promise<T> {
  let timer: NodeJS.Timeout;
  return Promise.race([p, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(late()), ms)))]).finally(() => clearTimeout(timer));
}

/** A connection read line by line. */
class LineSocket {
  private buf = "";
  private received = 0;
  private error: Error | null = null;
  private wake: (() => void) | null = null;

  constructor(readonly sock: net.Socket) {
    sock.on("data", this.onData);
    sock.on("error", this.onError);
    sock.on("close", this.onClose);
  }

  private onData = (d: Buffer): void => {
    this.received += d.length;
    if (this.received > MAX_BYTES) this.fail(new Error("too much data"));
    else this.buf += d.toString("latin1");
    this.wake?.();
  };
  private onError = (e: Error): void => this.fail(e);
  private onClose = (): void => this.fail(Object.assign(new Error("closed"), { code: "CLOSED" }));
  private fail(e: Error): void {
    this.error ??= e;
    this.wake?.();
  }

  async line(): Promise<string> {
    for (;;) {
      const nl = this.buf.indexOf("\n");
      if (nl >= 0) {
        const line = this.buf.slice(0, nl).replace(/\r$/, "");
        this.buf = this.buf.slice(nl + 1);
        return line;
      }
      if (this.error) throw this.error;
      await new Promise<void>((r) => (this.wake = r));
      this.wake = null;
    }
  }

  send(s: string): void {
    this.sock.write(s, "latin1");
  }

  /** Hands the socket over, for a TLS handshake on it. */
  release(): net.Socket {
    this.sock.off("data", this.onData).off("error", this.onError).off("close", this.onClose);
    // What came before the handshake was sent in clear and means nothing.
    this.buf = "";
    return this.sock;
  }
}

function connected(sock: net.Socket, event: "connect" | "secureConnect"): Promise<void> {
  return new Promise((resolve, reject) => {
    sock.once("error", reject);
    sock.once("close", () => reject(Object.assign(new Error("closed"), { code: "CLOSED" })));
    sock.once(event, () => {
      sock.removeListener("error", reject);
      resolve();
    });
  });
}

const serverName = (host: string) => (net.isIP(host) ? {} : { servername: host });

export interface ProbeResult {
  /** Dovecot, Postfix, Cyrus and so on, when the server says so. */
  software: string | null;
}

export interface ProbeOptions {
  resolve?: Resolve;
  timeoutMs?: number;
  /** Go on with a certificate that isn't right and hand the problem to this function. */
  onCertificate?: (p: Problem) => void;
}

const SOFTWARE = /\b(Dovecot|Cyrus|Courier|Postfix|Exim|Stalwart|Zimbra|hMailServer|MailEnable|Haraka|OpenSMTPD|Gimap)\b/i;
const NAMES: Record<string, string> = { gimap: "Gmail" };
const softwareIn = (text: string): string | null => {
  const m = SOFTWARE.exec(text)?.[1];
  return m ? (NAMES[m.toLowerCase()] ?? m) : null;
};

/** Connects to a service as configured and says goodbye; throws a Problem. */
export async function probe(service: ProviderService, s: ServiceSettings, opts: ProbeOptions = {}): Promise<ProbeResult> {
  const { host, port, security } = s;
  const sockets: net.Socket[] = [];
  const at: { stage: "connect" | "handshake" | "talk" } = { stage: "connect" };
  const encrypt = async (over: net.Socket | null): Promise<tls.TLSSocket> => {
    const sock = tls.connect({
      ...(over ? { socket: over } : { host, port, ...checkedConnection(host, opts.resolve) }),
      ...serverName(host),
      // Judged below, so a caller that only looks for servers can go on.
      rejectUnauthorized: false,
    });
    sockets.push(sock);
    if (!over) sock.once("connect", () => (at.stage = "handshake"));
    else at.stage = "handshake";
    await connected(sock, "secureConnect");
    at.stage = "talk";
    // The name is checked here: Node takes another one when `host` is an IP address.
    const cert = sock.getPeerCertificate();
    const untrusted = codeOf(sock.authorizationError);
    const wrong =
      untrusted && untrusted !== "ERR_TLS_CERT_ALTNAME_INVALID"
        ? Object.assign(new Error("certificate"), { code: untrusted })
        : tls.checkServerIdentity(host, cert);
    if (wrong) {
      const p = connectionProblem(wrong, host, port);
      if (!opts.onCertificate) throw p;
      opts.onCertificate(p);
    }
    return sock;
  };
  const run = async (): Promise<ProbeResult> => {
    let sock: net.Socket;
    if (security === "tls") sock = await encrypt(null);
    else {
      sock = net.connect({ host, port, ...checkedConnection(host, opts.resolve) });
      sockets.push(sock);
      await connected(sock, "connect");
      at.stage = "talk";
    }
    // DAV is judged by a request of its own (admin/dav.ts).
    if (service === "carddav" || service === "caldav") return { software: null };
    const talk = { imap: talkImap, smtp: talkSmtp, sieve: talkSieve }[service];
    return talk(new LineSocket(sock), s, async (plain) => new LineSocket(await encrypt(plain.release())));
  };
  try {
    return await inTime(run(), opts.timeoutMs ?? PROBE_TIMEOUT_MS, () =>
      // A server that says nothing on an open port waits for a TLS handshake;
      // one that never finishes a handshake doesn't speak TLS there.
      at.stage === "connect" || (at.stage === "talk" && security === "tls")
        ? new Problem("timeout", { host, port })
        : new Problem("tls_wrong_mode", { host, port }),
    );
  } catch (e) {
    if ((e as { code?: unknown }).code === "CLOSED") throw new Problem(at.stage === "handshake" ? "tls_wrong_mode" : "failed", { host, port });
    throw connectionProblem(e, host, port);
  } finally {
    for (const sock of sockets) {
      sock.on("error", () => {});
      sock.destroy();
    }
  }
}

function codeOf(e: unknown): string {
  return typeof e === "string" ? e : String((e as { code?: unknown } | null)?.code ?? "");
}

type Upgrade = (plain: LineSocket) => Promise<LineSocket>;
const where = (s: ServiceSettings) => ({ host: s.host, port: s.port });

async function talkImap(conn: LineSocket, s: ServiceSettings, upgrade: Upgrade): Promise<ProbeResult> {
  const greeting = await conn.line();
  if (/^\* BYE\b/i.test(greeting)) throw new Problem("try_later");
  if (!/^\* (OK|PREAUTH)\b/i.test(greeting)) throw new Problem("wrong_service", where(s));
  const capabilities = async (): Promise<string> => {
    conn.send("a1 CAPABILITY\r\n");
    let caps = "";
    for (;;) {
      const line = await conn.line();
      if (/^\* CAPABILITY /i.test(line)) caps += ` ${line.slice(13).toUpperCase()} `;
      if (/^a1 /i.test(line)) return caps;
    }
  };
  let caps = await capabilities();
  if (s.security === "starttls") {
    if (!caps.includes(" STARTTLS ")) throw new Problem("starttls_missing", where(s));
    conn.send("a2 STARTTLS\r\n");
    for (;;) {
      const line = await conn.line();
      if (!/^a2 /i.test(line)) continue;
      if (!/^a2 OK\b/i.test(line)) throw new Problem("starttls_missing", where(s));
      break;
    }
    conn = await upgrade(conn);
    caps = await capabilities();
  }
  if (caps.includes(" LOGINDISABLED ") && !/ AUTH=(PLAIN|LOGIN) /.test(caps)) throw new Problem("login_not_offered", where(s));
  conn.send("a3 LOGOUT\r\n");
  return { software: softwareIn(greeting) };
}

async function talkSmtp(conn: LineSocket, s: ServiceSettings, upgrade: Upgrade): Promise<ProbeResult> {
  const answer = async (): Promise<{ code: number; lines: string[] }> => {
    const lines: string[] = [];
    for (;;) {
      const line = await conn.line();
      const m = /^(\d{3})([ -]?)(.*)$/.exec(line);
      if (!m) throw new Problem("wrong_service", where(s));
      lines.push(m[3]!);
      if (m[2] !== "-") return { code: Number(m[1]), lines };
    }
  };
  const greeting = await answer();
  if (greeting.code === 421 || greeting.code === 554) throw new Problem("try_later");
  if (greeting.code !== 220) throw new Problem("wrong_service", where(s));
  const hello = async (): Promise<string[]> => {
    conn.send("EHLO [127.0.0.1]\r\n");
    const ehlo = await answer();
    if (ehlo.code !== 250) throw new Problem("wrong_service", where(s));
    return ehlo.lines.map((l) => l.toUpperCase());
  };
  let offers = await hello();
  if (s.security === "starttls") {
    if (!offers.some((l) => l.trim() === "STARTTLS")) throw new Problem("starttls_missing", where(s));
    conn.send("STARTTLS\r\n");
    if ((await answer()).code !== 220) throw new Problem("starttls_missing", where(s));
    conn = await upgrade(conn);
    offers = await hello();
  }
  if (!offers.some((l) => /^AUTH[ =].*\b(PLAIN|LOGIN)\b/.test(l))) throw new Problem("login_not_offered", where(s));
  conn.send("QUIT\r\n");
  return { software: softwareIn(greeting.lines[0] ?? "") };
}

async function talkSieve(conn: LineSocket, s: ServiceSettings, upgrade: Upgrade): Promise<ProbeResult> {
  const capabilities = async (): Promise<Map<string, string>> => {
    const caps = new Map<string, string>();
    for (;;) {
      const line = await conn.line();
      if (/^OK\b/i.test(line)) return caps;
      if (/^(BYE|NO)\b/i.test(line)) throw new Problem("try_later");
      const m = /^"([^"]+)"(?:\s+"([^"]*)")?/.exec(line);
      if (!m) throw new Problem("wrong_service", where(s));
      caps.set(m[1]!.toUpperCase(), m[2] ?? "");
    }
  };
  let caps = await capabilities();
  if (!caps.has("SIEVE") && !caps.has("IMPLEMENTATION")) throw new Problem("wrong_service", where(s));
  if (s.security === "starttls") {
    if (!caps.has("STARTTLS")) throw new Problem("starttls_missing", where(s));
    conn.send("STARTTLS\r\n");
    if (!/^OK\b/i.test(await conn.line())) throw new Problem("starttls_missing", where(s));
    conn = await upgrade(conn);
    caps = await capabilities();
  }
  if (!/\bPLAIN\b/i.test(caps.get("SASL") ?? "")) throw new Problem("login_not_offered", where(s));
  conn.send("LOGOUT\r\n");
  return { software: softwareIn(caps.get("IMPLEMENTATION") ?? "") };
}
