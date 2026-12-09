// Test helper: an in-memory ManageSieve server on a loopback port that keeps
// its scripts and the verbs it was sent. It answers the way Dovecot does,
// `{N}` literals on NO lines (compile errors) included, and without VERSION
// plays a server from before RFC 5804, which has neither RENAMESCRIPT nor
// CHECKSCRIPT. With `literalNames` it lists a name holding a quote or a
// backslash as a literal, the way Cyrus does. Not a spec; vitest does not
// pick it up.

import net from "node:net";

export class FakeSieve {
  /** The one login it accepts. */
  login = { user: "u", pass: "p" };
  scripts = new Map<string, string>();
  active: string | null = null;
  extensions = "fileinto vacation include imap4flags";
  version = true;
  literalNames = false;
  /** The atom after the active script's name; RFC 5804 §2.7 shows it in both cases. */
  activeAtom = "ACTIVE";
  /** When false, a connection is turned away with BYE in place of the greeting. */
  up = true;
  /** Connections still open. */
  connections = 0;
  /** What a verb answers in place of doing its work, e.g. `NO (TRYLATER) "Busy"\r\n`. */
  answers = new Map<string, string>();
  commands: string[] = [];
  /** AUTHENTICATE commands received, refused ones included. */
  logins = 0;
  private server!: net.Server;
  port = 0;

  async listen(): Promise<void> {
    this.server = net.createServer((sock) => this.session(sock));
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", () => r()));
    this.port = (this.server.address() as net.AddressInfo).port;
  }

  close(): void {
    this.server.close();
  }

  private session(sock: net.Socket): void {
    sock.on("error", () => {});
    this.connections++;
    sock.on("close", () => this.connections--);
    let buf = Buffer.alloc(0);
    const send = (s: string) => sock.write(s);
    if (!this.up) {
      sock.end('BYE "Not accepting connections"\r\n');
      return;
    }
    send(
      `"IMPLEMENTATION" "FakeSieve 1.0"\r\n"SIEVE" "${this.extensions}"\r\n"MAXREDIRECTS" "4"\r\n"NOTIFY" "mailto"\r\n` +
        (this.version ? `"VERSION" "1.0"\r\n` : "") +
        `OK "ready"\r\n`,
    );
    const q = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
    const literal = (s: string) => `{${Buffer.byteLength(s)}}\r\n${s}`;

    const handle = (line: string, payload: string | null) => {
      const verb = line.split(" ")[0]!.toUpperCase();
      const args = [...line.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]!.replace(/\\(.)/g, "$1"));
      if (verb !== "AUTHENTICATE") this.commands.push(verb);
      const answer = this.answers.get(verb);
      if (answer !== undefined) return send(answer);
      switch (verb) {
        case "AUTHENTICATE": {
          this.logins++;
          const [, user, pass] = Buffer.from(payload ?? "", "base64").toString("utf8").split("\0");
          send(user === this.login.user && pass === this.login.pass ? "OK\r\n" : 'NO "auth"\r\n');
          return;
        }
        case "LISTSCRIPTS":
          for (const name of this.scripts.keys()) {
            const shown = this.literalNames && /["\\]/.test(name) ? literal(name) : q(name);
            send(`${shown}${this.active === name ? ` ${this.activeAtom}` : ""}\r\n`);
          }
          send("OK\r\n");
          return;
        case "GETSCRIPT": {
          const body = this.scripts.get(args[0]!);
          if (body === undefined) return send('NO (NONEXISTENT) "There is no script by that name"\r\n');
          send(`${literal(body)}\r\nOK\r\n`);
          return;
        }
        case "PUTSCRIPT":
        case "CHECKSCRIPT": {
          if (verb === "CHECKSCRIPT" && !this.version) return send('NO "unknown command"\r\n');
          const body = payload ?? "";
          if (/\bbogus\b/.test(body)) return send(`NO ${literal("line 1: error: unknown command 'bogus'.\nerror: validation failed.")}\r\n`);
          if (verb === "PUTSCRIPT") this.scripts.set(args[0]!, body);
          send("OK\r\n");
          return;
        }
        case "SETACTIVE":
          if (args[0] === "") this.active = null;
          else if (!this.scripts.has(args[0]!)) return send('NO (NONEXISTENT) "no such script"\r\n');
          else this.active = args[0]!;
          send("OK\r\n");
          return;
        case "DELETESCRIPT":
          if (!this.scripts.has(args[0]!)) return send('NO (NONEXISTENT) "no such script"\r\n');
          if (this.active === args[0]) return send('NO (ACTIVE) "script is active"\r\n');
          this.scripts.delete(args[0]!);
          send("OK\r\n");
          return;
        case "RENAMESCRIPT": {
          if (!this.version) return send('NO "unknown command"\r\n');
          const body = this.scripts.get(args[0]!);
          if (body === undefined) return send('NO (NONEXISTENT) "no such script"\r\n');
          if (this.scripts.has(args[1]!)) return send('NO (ALREADYEXISTS) "exists"\r\n');
          this.scripts.delete(args[0]!);
          this.scripts.set(args[1]!, body);
          if (this.active === args[0]) this.active = args[1]!;
          send("OK\r\n");
          return;
        }
        case "LOGOUT":
          send('OK "bye"\r\n');
          sock.end();
          return;
        default:
          send('NO "unknown"\r\n');
      }
    };

    let pending: { line: string; need: number } | null = null;
    sock.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      while (true) {
        if (pending) {
          if (buf.length < pending.need + 2) return;
          const payload = buf.subarray(0, pending.need).toString("utf8");
          buf = buf.subarray(pending.need + 2);
          const { line } = pending;
          pending = null;
          handle(line, payload);
          continue;
        }
        const idx = buf.indexOf("\r\n");
        if (idx < 0) return;
        const line = buf.subarray(0, idx).toString("utf8");
        buf = buf.subarray(idx + 2);
        const lit = /\{(\d+)\+?\}$/.exec(line);
        if (lit) pending = { line, need: Number(lit[1]) };
        else handle(line, null);
      }
    });
  }
}
