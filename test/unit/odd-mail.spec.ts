// One message imapflow can't read whole must not take the others of a FETCH
// with it, and is listed itself.

import net from "node:net";
import { afterEach, expect, it } from "vitest";
import type { ImapFlow } from "imapflow";
import { openImap } from "../../src/imap/client.js";
import { fetchEmailsBatch } from "../../src/imap/fetcher.js";
import { trimAnswer } from "../../src/imap/trimAnswer.js";
import type { AccountRow, MailboxRow } from "../../src/state/store.js";
import type { ProviderConfig } from "../../src/util/config.js";

const HEADER = "From: =?utf-8?q?J=C3=BCrgen?= <j@example.org>\r\nSubject: odd\r\nDate: Sat, 26 Dec 2026 08:00:00 +0000\r\nMessage-ID: <odd@example.org>\r\nReferences: <root@example.org>\r\nContent-Type: text/html; charset=utf-8\r\n";
const literal = (s: string) => `{${Buffer.byteLength(s)}}\r\n${s}`;
const envelope = (n: number, cc = "NIL") => `("Sat, 26 Dec 2026 08:00:00 +0000" "mail ${n}" ((NIL NIL "a" "example.org")) NIL NIL NIL ${cc} NIL NIL "<${n}@example.org>")`;
const PART = '("TEXT" "PLAIN" NIL NIL NIL "7BIT" 5 1)';
const row = (n: number, env: string, structure = PART) => `* ${n} FETCH (UID ${n} FLAGS (\\Seen) INTERNALDATE "26-Dec-2026 08:00:00 +0000" RFC822.SIZE 5 ENVELOPE ${env} BODYSTRUCTURE ${structure} BODY[HEADER.FIELDS (MESSAGE-ID)] ${literal(`Message-ID: <${n}@example.org>\r\n\r\n`)})\r\n`;

let server: net.Server;
let client: ImapFlow;
afterEach(() => {
  client.close();
  server.close();
});

/** Message 2 of three is answered with `odd`, and with `later` when it is asked for again. */
async function list(odd: string, later = odd) {
  let asked = 0;
  await serve((line) => {
    if (/ENVELOPE/.test(line)) return asked++ ? later : row(1, envelope(1)) + odd + row(3, envelope(3));
    if (/BODY\.PEEK\[HEADER\]/.test(line)) return `* 2 FETCH (UID 2 BODY[HEADER]<0> ${literal(HEADER + "\r\n")})\r\n`;
    if (/HEADER\.FIELDS/.test(line)) return `* 2 FETCH (UID 2 FLAGS (\\Flagged) INTERNALDATE "26-Dec-2026 08:00:00 +0000" RFC822.SIZE 9 BODY[HEADER.FIELDS (SUBJECT)] ${literal(HEADER.replace(/^From.*\r\n/, "") + "\r\n")})\r\n`;
    return "";
  });
  return read([1, 2, 3]);
}

/** A server that answers a FETCH with `fetched`: refused when it is null, hung up when undefined. */
async function serve(fetched: (line: string) => string | null | undefined, exists = 3) {
  server = net.createServer((sock) => {
    sock.on("error", () => {});
    sock.write("* OK ready\r\n");
    let buf = "";
    sock.on("data", (d) => {
      buf += d.toString("latin1");
      for (let nl = buf.indexOf("\r\n"); nl >= 0; nl = buf.indexOf("\r\n")) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 2);
        const tag = line.split(" ")[0];
        let answer: string | null | undefined = "";
        if (/ CAPABILITY/i.test(line)) answer = "* CAPABILITY IMAP4rev1\r\n";
        else if (/ SELECT /i.test(line)) answer = `* ${exists} EXISTS\r\n* OK [UIDVALIDITY 1] ok\r\n`;
        else if (/ FETCH /i.test(line)) answer = fetched(line);
        if (answer === undefined) return void sock.destroy();
        sock.write(answer === null ? `${tag} BAD line too large\r\n` : `${answer}${tag} OK done\r\n`);
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as net.AddressInfo;
  const at = { host: "127.0.0.1", port, secure: false };
  client = await openImap({ provider: { imap: at, smtp: at, auth: { mech: ["PLAIN"] } } as unknown as ProviderConfig, creds: { mech: "PLAIN", username: "u", password: "fake-password" } });
}

async function read(uids: number[], options = {}) {
  const lock = await client.getMailboxLock("INBOX");
  const mails = await fetchEmailsBatch(client, { id: 1 } as AccountRow, { id: 1, name: "INBOX", uidvalidity: 1 } as MailboxRow, uids, { wantsPreview: false, ...options });
  lock.release();
  return mails;
}

const nested = "(".repeat(150) + PART + ' "MIXED")'.repeat(150);
it.each([
  ["300,000 addresses", row(2, envelope(2, `(${'(NIL NIL "a" "b")'.repeat(300_000)})`))],
  ["parts nested 150 levels deep", row(2, envelope(2), nested)],
  ["an answer that breaks the grammar", '* 2 FETCH (UID 2 ENVELOPE ("a" "unclosed)\r\n'],
])("lists the others and the odd one: %s", async (_what, odd) => {
  const mails = await list(odd);
  expect([1, 3].map((n) => mails.get(n)?.subject)).toEqual(["mail 1", "mail 3"]);
  expect(mails.get(2)).toMatchObject({
    subject: "odd",
    from: [{ name: "Jürgen", email: "j@example.org" }],
    sentAt: "2026-12-26T08:00:00.000Z",
    keywords: { $flagged: true },
    references: ["root@example.org"],
    htmlBody: [{ partId: "1", type: "text/html", charset: "utf-8" }],
    hasAttachment: false,
  });
  expect(client.usable).toBe(true);
});

it("reads a message like any other that the connection learned of between two requests", async () => {
  const mails = await list("", row(2, envelope(2)));
  expect(mails.get(2)).toMatchObject({ subject: "mail 2", textBody: [{ type: "text/plain" }] });
});

it("reads the text of the others beside messages with thousands of parts", async () => {
  // Like Dovecot: a long line is refused, and after 20 refused ones it hangs up.
  let refused = 0;
  const parts = (n: number) => `(${PART.repeat(n)} "MIXED")`;
  const structures = [...Array.from({ length: 25 }, (_, i) => parts(5000 + i)), PART];
  await serve((line) => {
    if (line.length > 65_536) return ++refused < 20 ? null : undefined;
    if (/ENVELOPE/.test(line)) return structures.map((s, i) => row(i + 1, envelope(i + 1), s)).join("");
    const [, from, to = from] = /UID FETCH (\d+)(?::(\d+))? /.exec(line)!;
    const texts = [...line.matchAll(/BODY\.PEEK\[([\d.]+)\]/g)].map((m) => `BODY[${m[1]}] ${literal(`text ${m[1]}`)}`).join(" ");
    return Array.from({ length: Number(to) - Number(from) + 1 }, (_, i) => Number(from) + i).map((uid) => `* ${uid} FETCH (UID ${uid} ${texts})\r\n`).join("");
  }, structures.length);
  const mails = await read(structures.map((_, i) => i + 1), { fetchTextBodyValues: true });
  const values = (n: number) => mails.get(n)!.bodyValues!;
  expect(values(26)).toEqual({ "1": { value: "text 1", isEncodingProblem: false, isTruncated: false } });
  expect(values(1)["1000"]).toMatchObject({ value: "text 1000", isTruncated: false });
  expect(values(1)["1001"]).toEqual({ value: "", isEncodingProblem: false, isTruncated: true });
  expect(client.usable).toBe(true);
});

it("keeps the short items of an answer that is cut down, with their literals", () => {
  const flood = `(${'(NIL NIL "x)\\"y" {1}\r\n)'.repeat(250_000)})`;
  const payload = Buffer.from(`* 7 FETCH (BODY[HEADER.FIELDS (A B)] {3}\r\n ENVELOPE ${flood} FLAGS (\\Seen $a) X {2}\r\n UID 9)`);
  const literals = [Buffer.from("one"), ...Array.from({ length: 250_000 }, () => Buffer.from("z")), Buffer.from("no")];
  const cut = trimAnswer({ payload, literals });
  expect(cut.payload.toString()).toBe("* 7 FETCH (BODY[HEADER.FIELDS (A B)] {3}\r\n FLAGS (\\Seen $a) X {2}\r\n UID 9)");
  expect(cut.literals.map(String)).toEqual(["one", "no"]);
});

it("leaves every other answer as it is", () => {
  for (const text of [`* SEARCH ${"1 ".repeat(1_000_000)}`, `* 1 FETCH (UID 1 ENVELOPE ("${"a ".repeat(1_000_000)}"))`, "* 1 FETCH (UID 1)"]) {
    const answer = { payload: Buffer.from(text), literals: [] };
    expect(trimAnswer(answer)).toBe(answer);
  }
});
