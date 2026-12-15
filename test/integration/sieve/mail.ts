// What the Sieve integration tests do with the mail server itself, without
// the proxy: read and write scripts over ManageSieve, deliver mail over LMTP
// or SMTP, look into mailboxes over IMAP. Plain sockets only, so a test sees
// the server as it is and not as the code under test reads it.

import net from "node:net";

/** A line-oriented connection with literal support ({N} or {N+} followed by N bytes). */
class Conn {
  private buf = Buffer.alloc(0);
  private waiters: Array<() => void> = [];
  private closed = false;

  private constructor(private readonly sock: net.Socket) {
    sock.on("data", (d) => {
      this.buf = Buffer.concat([this.buf, d]);
      this.wake();
    });
    sock.on("close", () => {
      this.closed = true;
      this.wake();
    });
    sock.on("error", () => {
      this.closed = true;
      this.wake();
    });
  }

  static open(host: string, port: number): Promise<Conn> {
    return new Promise((resolve, reject) => {
      const sock = net.connect({ host, port }, () => resolve(new Conn(sock)));
      sock.once("error", reject);
      sock.setTimeout(30_000, () => sock.destroy(new Error(`timeout talking to ${host}:${port}`)));
    });
  }

  private wake(): void {
    const w = this.waiters;
    this.waiters = [];
    for (const f of w) f();
  }

  private async more(): Promise<void> {
    if (this.closed) throw new Error("connection closed");
    await new Promise<void>((r) => this.waiters.push(r));
  }

  async line(): Promise<string> {
    for (;;) {
      const i = this.buf.indexOf("\r\n");
      if (i >= 0) {
        const l = this.buf.subarray(0, i).toString("utf8");
        this.buf = this.buf.subarray(i + 2);
        return l;
      }
      await this.more();
    }
  }

  async bytes(n: number): Promise<string> {
    while (this.buf.length < n) await this.more();
    const out = this.buf.subarray(0, n).toString("utf8");
    this.buf = this.buf.subarray(n);
    return out;
  }

  write(s: string): void {
    this.sock.write(s);
  }

  end(): void {
    this.sock.end();
  }
}

const literal = (s: string) => `{${Buffer.byteLength(s)}+}\r\n${s}`;
const quote = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

export interface ScriptInfo {
  name: string;
  active: boolean;
}

/** A logged-in ManageSieve session (RFC 5804). */
export class ManageSieve {
  private constructor(private readonly c: Conn) {}

  static async login(host: string, port: number, user: string, pass: string): Promise<ManageSieve> {
    const c = await Conn.open(host, port);
    const s = new ManageSieve(c);
    await s.response();
    const auth = Buffer.from(`\0${user}\0${pass}`).toString("base64");
    await s.command(`AUTHENTICATE "PLAIN" "${auth}"`);
    return s;
  }

  /** Reads up to the OK/NO/BYE line; lines before it come back, literals expanded. */
  private async response(): Promise<string[]> {
    const lines: string[] = [];
    for (;;) {
      let l = await this.c.line();
      const lit = /\{(\d+)\+?\}$/.exec(l);
      if (lit) {
        const body = await this.c.bytes(Number(lit[1]));
        l = l.slice(0, lit.index) + JSON.stringify(body);
        const rest = await this.c.line();
        l += rest;
      }
      if (/^(OK|NO|BYE)\b/i.test(l)) {
        if (!/^OK\b/i.test(l)) throw new Error(`ManageSieve: ${l}`);
        return lines;
      }
      lines.push(l);
    }
  }

  private async command(cmd: string): Promise<string[]> {
    this.c.write(`${cmd}\r\n`);
    return this.response();
  }

  async list(): Promise<ScriptInfo[]> {
    const lines = await this.command("LISTSCRIPTS");
    return lines.map((l) => {
      const m = /^"((?:[^"\\]|\\.)*)"(\s+ACTIVE)?/i.exec(l);
      if (!m) throw new Error(`ManageSieve: unexpected LISTSCRIPTS line ${l}`);
      return { name: m[1]!.replace(/\\(.)/g, "$1"), active: !!m[2] };
    });
  }

  async get(name: string): Promise<string> {
    this.c.write(`GETSCRIPT ${quote(name)}\r\n`);
    const head = await this.c.line();
    const lit = /^\{(\d+)\}$/.exec(head);
    if (!lit) throw new Error(`ManageSieve: GETSCRIPT ${name}: ${head}`);
    const body = await this.c.bytes(Number(lit[1]));
    await this.c.line();
    await this.response();
    return body;
  }

  async put(name: string, body: string): Promise<void> {
    await this.command(`PUTSCRIPT ${quote(name)} ${literal(body)}`);
  }

  async activate(name: string): Promise<void> {
    await this.command(`SETACTIVE ${quote(name)}`);
  }

  async logout(): Promise<void> {
    try {
      await this.command("LOGOUT");
    } catch {
      /* BYE */
    }
    this.c.end();
  }
}

/** Runs `fn` in a ManageSieve session for `user`. */
export async function withSieve<T>(
  host: string,
  port: number,
  user: string,
  pass: string,
  fn: (s: ManageSieve) => Promise<T>,
): Promise<T> {
  const s = await ManageSieve.login(host, port, user, pass);
  try {
    return await fn(s);
  } finally {
    await s.logout();
  }
}

export interface Message {
  from: string;
  to: string;
  subject: string;
  body?: string;
}

function rfc822(m: Message): string {
  const id = `<${Date.now()}.${Math.random().toString(36).slice(2)}@it.example>`;
  return [
    `From: ${m.from}`,
    `To: ${m.to}`,
    `Subject: ${m.subject}`,
    `Message-ID: ${id}`,
    `Date: ${new Date().toUTCString()}`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "",
    m.body ?? "Hello.",
    "",
  ].join("\r\n");
}

async function expect2xx(c: Conn, what: string): Promise<string> {
  for (;;) {
    const l = await c.line();
    if (/^\d{3}-/.test(l)) continue;
    if (!/^2\d\d /.test(l) && !/^354 /.test(l)) throw new Error(`${what}: ${l}`);
    return l;
  }
}

/**
 * Delivers a message over LMTP (Dovecot) or SMTP (Stalwart, port 25), as
 * the mail server's own delivery would, so Sieve runs on it.
 */
export async function deliver(host: string, port: number, m: Message, protocol: "lmtp" | "smtp"): Promise<void> {
  const c = await Conn.open(host, port);
  try {
    await expect2xx(c, "greeting");
    c.write(`${protocol === "lmtp" ? "LHLO" : "EHLO"} it.example\r\n`);
    await expect2xx(c, "hello");
    c.write(`MAIL FROM:<${m.from}>\r\n`);
    await expect2xx(c, "MAIL FROM");
    c.write(`RCPT TO:<${m.to}>\r\n`);
    await expect2xx(c, "RCPT TO");
    c.write("DATA\r\n");
    await expect2xx(c, "DATA");
    const data = rfc822(m).replace(/^\./gm, "..");
    c.write(`${data}.\r\n`);
    await expect2xx(c, "message");
    c.write("QUIT\r\n");
  } finally {
    c.end();
  }
}

/** Counts the messages in a mailbox over IMAP; 0 when it does not exist. */
export async function countMessages(
  host: string,
  port: number,
  user: string,
  pass: string,
  mailbox: string,
  search = "ALL",
): Promise<number> {
  const c = await Conn.open(host, port);
  let n = 0;
  const run = async (cmd: string): Promise<string[]> => {
    const tag = `a${++n}`;
    c.write(`${tag} ${cmd}\r\n`);
    const lines: string[] = [];
    for (;;) {
      const l = await c.line();
      if (l.startsWith(`${tag} `)) {
        if (!l.startsWith(`${tag} OK`)) throw new Error(`IMAP ${cmd}: ${l}`);
        return lines;
      }
      lines.push(l);
    }
  };
  try {
    await c.line();
    await run(`LOGIN ${quote(user)} ${quote(pass)}`);
    try {
      await run(`SELECT ${quote(mailbox)}`);
    } catch {
      return 0;
    }
    const found = (await run(`SEARCH ${search}`)).find((l) => l.startsWith("* SEARCH"));
    return found ? found.slice("* SEARCH".length).trim().split(/\s+/).filter(Boolean).length : 0;
  } finally {
    await run("LOGOUT").catch(() => undefined);
    c.end();
  }
}
