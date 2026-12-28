// What the connection test says about a mail server, against small servers
// that behave in the ways real ones do, with certificates made for the test.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { connectionProblem, Problem, serverSaid } from "../../src/admin/problems.js";
import { probe } from "../../src/admin/probe.js";
import type { ServiceSettings } from "../../src/admin/servers.js";
import { suggest } from "../../src/admin/suggest.js";

let dir: string;
let cert: { key: Buffer; cert: Buffer };
const open: net.Server[] = [];
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "legacy-proxy-probe-"));
  const at = (f: string) => path.join(dir, f);
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=mail.example.test", "-addext", "subjectAltName=DNS:mail.example.test", "-keyout", at("k"), "-out", at("c")], { stdio: "ignore" });
  cert = { key: fs.readFileSync(at("k")), cert: fs.readFileSync(at("c")) };
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
afterEach(() => {
  for (const s of open.splice(0)) s.close();
});

/** Says `greeting`, then answers each line with what `answer` gives. */
async function serve(greeting: string, answer: (line: string, sock: net.Socket) => string | null, secure = false): Promise<number> {
  const talk = (sock: net.Socket) => {
    sock.on("error", () => {});
    if (greeting) sock.write(greeting);
    sock.on("data", (d) => {
      for (const line of d.toString().split("\r\n").filter(Boolean)) {
        const a = answer(line, sock);
        if (a) sock.write(a);
      }
    });
  };
  const server = secure ? tls.createServer(cert, talk) : net.createServer(talk);
  server.on("tlsClientError", () => {});
  open.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return (server.address() as net.AddressInfo).port;
}
const imapAnswers = (caps: string) => (line: string) => (/CAPABILITY/.test(line) ? `* CAPABILITY IMAP4rev1 ${caps}\r\na1 OK done\r\n` : "a2 NO no\r\n");
const at = (port: number, security: ServiceSettings["security"], host = "mail.example.test"): ServiceSettings => ({ host, port, security, login: "address" });
const local = async () => [{ address: "127.0.0.1", family: 4 }];
const codeOf = (service: "imap" | "smtp" | "sieve", s: ServiceSettings, opts = {}) =>
  probe(service, s, { resolve: local, timeoutMs: 700, ...opts }).then((r) => r.software ?? "ok", (e: Problem) => e.code);

describe("a probe", () => {
  it("knows a server that works, and what it is", async () => {
    expect(await codeOf("imap", at(await serve("* OK Dovecot ready.\r\n", imapAnswers("AUTH=PLAIN")), "none"))).toBe("Dovecot");
  });

  it("says when STARTTLS is not offered, before anything secret could be sent", async () => {
    expect(await codeOf("imap", at(await serve("* OK ready\r\n", imapAnswers("AUTH=PLAIN")), "starttls"))).toBe("starttls_missing");
    expect(await codeOf("smtp", at(await serve("220 mx ESMTP Postfix\r\n", () => "250-mx\r\n250 AUTH PLAIN LOGIN\r\n"), "starttls"))).toBe("starttls_missing");
  });

  it("tells the wrong encryption from the wrong port", async () => {
    const plain = await serve("* OK ready\r\n", () => null);
    expect(await codeOf("imap", at(plain, "tls"))).toBe("tls_wrong_mode");
    const encrypted = await serve("* OK ready\r\n", () => null, true);
    expect(await codeOf("imap", at(encrypted, "starttls"))).toBe("tls_wrong_mode");
    expect(await codeOf("imap", at(await serve("220 mx ESMTP\r\n", () => null), "none"))).toBe("wrong_service");
    expect(await codeOf("smtp", at(await serve("SSH-2.0-OpenSSH_9\r\n", () => null), "none"))).toBe("wrong_service");
    expect(await codeOf("imap", at(1, "none"))).toBe("refused");
  });

  it("says when submission offers no sign-in, as port 25 does", async () => {
    expect(await codeOf("smtp", at(await serve("220 mx ESMTP\r\n", () => "250-mx\r\n250 SIZE 1\r\n"), "none"))).toBe("login_not_offered");
  });

  it("refuses a certificate of an unknown authority, and hands it over only when asked", async () => {
    const port = await serve("* OK ready\r\n", imapAnswers("AUTH=PLAIN"), true);
    expect(await codeOf("imap", at(port, "tls"))).toBe("tls_untrusted");
    const seen: string[] = [];
    expect(await codeOf("imap", at(port, "tls"), { onCertificate: (p: Problem) => seen.push(p.code) })).toBe("ok");
    expect(seen).toEqual(["tls_untrusted"]);
  });

  it("doesn't connect when a name leads to a link-local address, among others too", async () => {
    const mixed = async () => [{ address: "10.0.0.1", family: 4 }, { address: "169.254.169.254", family: 4 }];
    expect(await codeOf("imap", at(143, "none"), { resolve: mixed })).toBe("address_blocked");
    expect(await codeOf("imap", at(143, "none"), { resolve: async () => Promise.reject(new Error("no")) })).toBe("dns");
  });

  it("tries every address of a name, as the mail clients do", async () => {
    const port = await serve("* OK Dovecot ready.\r\n", imapAnswers("AUTH=PLAIN"));
    const resolve = async () => [{ address: "127.0.0.2", family: 4 }, { address: "::1", family: 6 }, { address: "127.0.0.1", family: 4 }];
    expect(await codeOf("imap", at(port, "none"), { resolve, timeoutMs: 3000 })).toBe("Dovecot");
  });

  it("gives up on a server that sends without end", async () => {
    expect(await codeOf("imap", at(await serve("x".repeat(100_000), () => null), "none"))).toBe("failed");
  });
});

describe("what is passed on of a server's answer", () => {
  it("names the certificate's names for a wrong name", () => {
    const e = Object.assign(new Error("x"), { code: "ERR_TLS_CERT_ALTNAME_INVALID", cert: { subjectaltname: "DNS:a.example, DNS:*.b.example, IP Address:10.0.0.1, DNS:<b>" } });
    expect(connectionProblem(Object.assign(new Error("fetch failed"), { cause: e }), "h", 1).params).toEqual({ host: "h", names: ["a.example", "*.b.example", "10.0.0.1"] });
  });

  it("is one short line without the password", () => {
    expect(serverSaid("no\r\n\u0007 way \u202e s3cret c3VjcmV0", "s3cret")).toBe("no way *** c3VjcmV0");
    expect(serverSaid("x".repeat(500))).toHaveLength(200);
  });
});

describe("a suggestion", () => {
  type Deps = Parameters<typeof suggest>[1];
  /** A world where only the listed `host:port` answer. */
  const world = (up: Record<string, Problem | null>, more: Deps = {}): Deps => ({
    resolve: local,
    resolveSrv: async () => Promise.reject(new Error("none")),
    resolveMx: async () => Promise.reject(new Error("none")),
    fetchText: async () => Promise.reject(new Error("none")),
    davAt: async () => null,
    probe: async (_service, s, opts) => {
      const answer = up[`${s.host}:${s.port}`];
      if (answer === undefined) throw new Problem("refused");
      if (answer) opts?.onCertificate?.(answer);
      return { software: "Dovecot" };
    },
    ...more,
  });

  it("takes what the domain publishes before guessing", async () => {
    const xml = `<clientConfig><incomingServer type="imap"><hostname>imap.host.example</hostname><port>993</port><socketType>SSL</socketType><username>%EMAILLOCALPART%</username></incomingServer>
      <outgoingServer type="smtp"><hostname>smtp.host.example</hostname><port>587</port><socketType>STARTTLS</socketType></outgoingServer></clientConfig>`;
    const s = await suggest({ domain: "example.com", host: null }, world({ "imap.host.example:993": null, "smtp.host.example:587": null, "mail.example.com:993": null }, { fetchText: async () => xml }));
    expect(s).toMatchObject({ found: true, sources: { imap: "autoconfig", smtp: "autoconfig", sieve: null } });
    expect(s.server.imap).toEqual({ host: "imap.host.example", port: 993, security: "tls", login: "name" });
    expect(s.server.smtp).toMatchObject({ host: "smtp.host.example", port: 587, security: "starttls" });
  });

  it("finds a server on its usual ports, also only on 143 and 587", async () => {
    const s = await suggest({ domain: null, host: "mail.example.com" }, world({ "mail.example.com:143": null, "mail.example.com:587": null, "mail.example.com:4190": null }));
    expect(s.server).toMatchObject({ imap: { port: 143, security: "starttls" }, smtp: { port: 587, security: "starttls" }, sieve: { port: 4190 }, carddav: null });
    expect(s.sources).toEqual({ imap: "probe", smtp: "probe", sieve: "probe", carddav: null, caldav: null });
  });

  it("says when there is no filter service, and when there is one without encryption", async () => {
    const up = { "mail.example.com:993": null, "mail.example.com:465": null };
    const notes = async (more: Record<string, Problem | null>, deps: Deps = {}) => {
      const s = await suggest({ domain: null, host: "mail.example.com" }, world({ ...up, ...more }, deps));
      expect(s.server.sieve === null).toBe(s.notes.length > 0);
      return s.notes;
    };
    expect(await notes({ "mail.example.com:4190": null })).toEqual([]);
    expect(await notes({})).toEqual([{ code: "sieve_not_found", params: { host: "mail.example.com" } }]);
    const { probe } = world({ ...up, "mail.example.com:4190": null })!;
    const plain: typeof probe = async (service, s, opts) => {
      if (service === "sieve" && s.security !== "none") throw new Problem("starttls_missing");
      return probe!(service, s, opts);
    };
    expect(await notes({}, { probe: plain })).toEqual([{ code: "sieve_no_encryption", params: { host: "mail.example.com" } }]);
  });

  it("uses the name in the certificate when it is the same server, and says so when it isn't", async () => {
    const wrong = new Problem("tls_name", { host: "mail.example.com", names: ["*.hoster.example", "mx1.hoster.example"] });
    const up = { "mail.example.com:993": wrong };
    expect((await suggest({ domain: "example.com", host: null }, world(up))).server.imap.host).toBe("mx1.hoster.example");
    const elsewhere = async (h: string) => [{ address: h === "mx1.hoster.example" ? "10.0.0.2" : "10.0.0.1", family: 4 }];
    const s = await suggest({ domain: "example.com", host: null }, world(up, { resolve: elsewhere }));
    expect(s.server.imap.host).toBe("mail.example.com");
    expect(s.notes.map((n) => n.code)).toEqual(["certificate_name", "sieve_not_found"]);
  });

  it("knows Google and Microsoft by where a domain's mail goes", async () => {
    const mx = (exchange: string) => ({ resolveMx: async () => [{ exchange, priority: 1 }] });
    const google = await suggest({ domain: "firm.example", host: null }, world({}, mx("aspmx.l.google.com")));
    expect(google.server.imap.host).toBe("imap.gmail.com");
    expect(google.notes.map((n) => n.code)).toEqual(["gmail_app_password"]);
    const microsoft = await suggest({ domain: "firm.example", host: null }, world({}, mx("firm-example.mail.protection.outlook.com")));
    expect(microsoft.notes.map((n) => n.code)).toEqual(["microsoft_no_password"]);
  });

  it("starts the form with a guess when nothing answers", async () => {
    const s = await suggest({ domain: "example.com", host: null }, world({}));
    expect(s.found).toBe(false);
    expect(s.server.imap).toEqual({ host: "mail.example.com", port: 993, security: "tls", login: "address" });
  });
});
