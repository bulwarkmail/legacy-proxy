// What one answer of an IMAP server may hold: little until the login is
// accepted, as much as any mail or folder needs after it.

import net from "node:net";
import { afterEach, expect, it } from "vitest";
import type { ImapFlow } from "imapflow";
import libmime from "libmime";
import { openImap } from "../../src/imap/client.js";
import type { ProviderConfig } from "../../src/util/config.js";

const MB = 1024 * 1024;
let server: net.Server;
const clients: ImapFlow[] = [];
afterEach(() => {
  for (const c of clients.splice(0)) c.close();
  server.close();
});

/** A server that accepts any login and answers the named commands with `answers`. */
async function connect(answers: Record<string, string>): Promise<ImapFlow> {
  server = net.createServer((sock) => {
    sock.on("error", () => {});
    sock.write("* OK ready\r\n");
    let buf = "";
    sock.on("data", (d) => {
      buf += d.toString("latin1");
      for (let nl = buf.indexOf("\r\n"); nl >= 0; nl = buf.indexOf("\r\n")) {
        const [tag, ...words] = buf.slice(0, nl).split(" ");
        buf = buf.slice(nl + 2);
        const verb = (words[0] === "UID" ? words[1] : words[0])!.toUpperCase();
        const plain = verb === "CAPABILITY" ? "* CAPABILITY IMAP4rev1\r\n" : verb === "SELECT" ? "* 2 EXISTS\r\n* OK [UIDVALIDITY 1] ok\r\n" : "";
        sock.write(`${answers[verb] ?? plain}${tag} OK done\r\n`, "latin1");
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as net.AddressInfo;
  const provider = { imap: { host: "127.0.0.1", port, secure: false }, smtp: { host: "127.0.0.1", port: 9, secure: false }, auth: { mech: ["PLAIN"] } } as unknown as ProviderConfig;
  const client = await openImap({ provider, creds: { mech: "PLAIN", username: "u", password: "fake-password" } });
  clients.push(client);
  return client;
}

it("gives up on a server whose first answers are far too long", async () => {
  await expect(connect({ CAPABILITY: `* CAPABILITY IMAP4rev1 ${"A".repeat(MB)}\r\n` })).rejects.toMatchObject({ code: "LineTooLarge" });
});

it("reads the search result of a large folder and a large mail", async () => {
  const uids = Array.from({ length: 200_000 }, (_, i) => 1_000_000 + i);
  const mail = "x".repeat(30 * MB);
  const client = await connect({
    SEARCH: `* SEARCH ${uids.join(" ")}\r\n`,
    FETCH: `* 1 FETCH (UID 1 BODY[] {${mail.length}}\r\n${mail})\r\n`,
  });
  const lock = await client.getMailboxLock("INBOX");
  expect(await client.search({ all: true }, { uid: true })).toHaveLength(200_000);
  const got = await client.fetchOne("1", { uid: true, source: true }, { uid: true });
  expect(got && got.source?.length).toBe(30 * MB);
  lock.release();
});

/** The subject and first sender imapflow reads from an ENVELOPE. */
async function envelope(subject: string, name: string) {
  const str = (s: string) => `{${Buffer.byteLength(s, "latin1")}}\r\n${s}`;
  const client = await connect({ FETCH: `* 1 FETCH (UID 1 ENVELOPE (NIL ${str(subject)} ((${str(name)} NIL "a" "example.org")) NIL NIL NIL NIL NIL NIL NIL))\r\n` });
  const lock = await client.getMailboxLock("INBOX");
  const start = performance.now();
  const got = await client.fetchOne("1", { uid: true, envelope: true }, { uid: true });
  const ms = performance.now() - start;
  lock.release();
  return { ms, subject: got && got.envelope?.subject, name: got && got.envelope?.from?.[0]?.name };
}

it("decodes the words of a subject and a name, also in a character set nobody knows", async () => {
  expect(await envelope("=?iso-8859-1?q?J=FCrgen?= =?x-nope?q?a_b?=", "=?windows-1251?b?z/Do4uXy?=")).toMatchObject({ subject: "Jürgena b", name: "Привет" });
});

it("reads an envelope with parts missing as imapflow does", async () => {
  // Name, mailbox and host in turn: NIL host and mailbox open and close a group (RFC 9051 §7.5.2).
  const people = '((NIL NIL "a" "example.org")("" NIL "b" "example.org")(NIL NIL "Team" NIL)(NIL NIL "c" "example.org")(NIL NIL NIL NIL)(NIL NIL NIL "example.org")("=?utf-8?q?J=C3=BC?=" NIL "d" "example.org"))';
  const client = await connect({ FETCH: `* 1 FETCH (UID 1 ENVELOPE (NIL NIL ${people} NIL NIL ${people} NIL NIL NIL NIL))\r\n* 2 FETCH (UID 2 ENVELOPE (NIL NIL NIL NIL NIL NIL NIL NIL NIL NIL))\r\n* 3 FETCH (UID 3 ENVELOPE (NIL "" ((NIL NIL "0" "false")) NIL NIL NIL NIL NIL NIL NIL))\r\n` });
  const lock = await client.getMailboxLock("INBOX");
  const read = [];
  for await (const m of client.fetch("1:3", { uid: true, envelope: true }, { uid: true })) read.push(m.envelope);
  lock.release();
  const listed = [
    { name: "", address: "a@example.org" },
    { name: "", address: "b@example.org" },
    { name: "Team", address: "" },
    { name: "", address: "c@example.org" },
    { name: "", address: "@example.org" },
    { name: "Jü", address: "d@example.org" },
  ];
  expect(read).toEqual([{ from: listed, to: listed }, {}, { from: [{ name: "", address: "0@false" }] }]);
});

it("gives libmime every value as it came", () => {
  const values = [false, null, undefined, 0, 7, true, "", "x", Buffer.from("=?utf-8?q?=C3=BC?="), Buffer.from("x"), ["=?utf-8?q?a?="], "=?utf-8?q?=C3=BC?="];
  const plain = new libmime.Libmime();
  expect(values.map((v) => libmime.decodeWords(v))).toEqual(values.map((v) => plain.decodeWords(v)));
});

it("lists a mail whose subject holds tens of thousands of words in unknown character sets without a pause", async () => {
  const words = Array.from({ length: 60_000 }, (_, i) => `=?x${i}?q?a?=`).join(" ");
  const got = await envelope(words, "=?utf-8?q?J=C3=BCrgen?=");
  expect(got.ms).toBeLessThan(1000);
  expect(got.subject).toBe(words);
  // The next mail is read as ever.
  expect((await envelope("=?utf-8?q?=C3=BC?=", "x")).subject).toBe("ü");
});
