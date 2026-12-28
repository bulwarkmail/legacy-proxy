// Cyrus refuses to store a message that holds an LF without a CR. An email
// that is attached or imported gets CRLF line ends, and nothing else in it
// changes: where that isn't certain, an attached one goes out as a file.

import { describe, expect, it } from "vitest";
import { simpleParser } from "mailparser";
import { emailImport, emailSet } from "../../src/jmap/methods/email.js";
import { buildRfc822 } from "../../src/mapping/buildMime.js";
import { fakeFolders } from "./fake-folders.js";

const latin1 = (s: string) => Buffer.from(s, "latin1");
const crlf = (s: string) => latin1(s.replace(/\r?\n/g, "\r\n"));

async function attach(body: Buffer, name: string | null = "mail.eml") {
  const raw = await buildRfc822(
    {
      from: [{ email: "a@example.org" }],
      to: [{ email: "b@example.org" }],
      bodyValues: { t: { value: "see attached" }, h: { value: "<p>see attached</p>" } },
      textBody: [{ partId: "t" }],
      htmlBody: [{ partId: "h" }],
      attachments: [{ blobId: "U1", type: "message/rfc822", name, disposition: "attachment" }],
    },
    "example.org",
    () => ({ body, ctype: "message/rfc822" }),
  );
  const text = raw.toString("latin1");
  const boundary = /boundary="?([^"\r\n]+)/.exec(text)![1]!;
  const part = text.split(`\r\n--${boundary}`)[2]!.slice(2);
  const cut = part.indexOf("\r\n\r\n");
  return { raw, text, header: part.slice(0, cut), content: latin1(part.slice(cut + 4)) };
}

/** The attached file as a reader saves it. */
const saved = async (raw: Buffer) => (await simpleParser(raw)).attachments[0]!;

// A clear-signed mail (PGP/MIME) with an image: the signature is over the lines of its first part.
const SIGNED = [
  "From: Carol <carol@example.net>",
  "Subject: signed",
  'Content-Type: multipart/signed; boundary="s"; micalg=pgp-sha256; protocol="application/pgp-signature"',
  "",
  "--s",
  'Content-Type: multipart/mixed; boundary="m"',
  "",
  "--m",
  "Content-Type: text/plain; charset=utf-8",
  "Content-Transfer-Encoding: quoted-printable",
  "",
  "Gr=C3=BC=C3=9Fe, trailing space =20",
  ".",
  "-- ",
  "--m",
  "Content-Type: image/png",
  "Content-Transfer-Encoding: base64",
  "",
  "iVBORw0KGgo=",
  "--m--",
  "--s",
  "Content-Type: application/pgp-signature",
  "",
  "-----BEGIN PGP SIGNATURE-----",
  "--s--",
  "",
].join("\n");

describe("an email attached to a message", () => {
  it.each([
    ["LF", SIGNED],
    ["CR", SIGNED.replace(/\n/g, "\r")],
    ["LF and CRLF", SIGNED.replace("\n", "\r\n")],
    ["CRLF", SIGNED.replace(/\n/g, "\r\n")],
  ])("goes out with CRLF when it has %s, every line as it was", async (_ends, mail) => {
    const { raw, header, content } = await attach(latin1(mail));
    expect(content).toEqual(crlf(SIGNED));
    expect(header).toMatch(/^Content-Type: message\/rfc822$/m);
    expect(header).not.toMatch(/Content-Transfer-Encoding/i);
    expect(raw.toString("latin1")).not.toMatch(/(^|[^\r])\n|\r(?!\n)/);
  });

  it("is announced as 8bit when it is, by every part around it too", async () => {
    const { header, content, text } = await attach(Buffer.from("Subject: Grüße\n\nGrüße\n"));
    expect(content).toEqual(Buffer.from("Subject: Grüße\r\n\r\nGrüße\r\n"));
    expect(header).toMatch(/^Content-Transfer-Encoding: 8bit$/m);
    expect(text.slice(0, text.indexOf("\r\n\r\n"))).toMatch(/^Content-Transfer-Encoding: 8bit$/m);
  });

  it.each([
    ["a NUL byte", "Subject: x\n\na\0b\n"],
    ["a line no mail server lets through whole", `Subject: x\r\n\r\n${"a".repeat(999)}\r\n`],
    ["a CR inside a header line", "Subject: odd\rBcc: y@example.org\nTo: z@example.org\n\nbody\n"],
    ["a CR before a CRLF", "Subject: x\r\r\nTo: z@example.org\r\n\r\nbody\r\n"],
    ["an LF in a part of raw bytes", "Content-Type: image/x\nContent-Transfer-Encoding:\n binary\n\n\x01\n\x02\r\n\x03"],
  ])("goes out as a file, byte for byte, with %s", async (_what, mail) => {
    const { raw, header } = await attach(latin1(mail), "Re: x");
    expect(header).toMatch(/^Content-Type: application\/octet-stream$/m);
    expect(header).toMatch(/^Content-Transfer-Encoding: base64$/m);
    const file = await saved(raw);
    expect(file.content).toEqual(latin1(mail));
    expect(file.filename).toBe("Re: x.eml");
  });

  it("stays an email with raw bytes in it whose lines end in CRLF already", async () => {
    const mail = "Content-Type: text/plain\r\nContent-Transfer-Encoding: binary\r\n\r\nx\r\n";
    const { header, content } = await attach(latin1(mail));
    expect(header).toMatch(/^Content-Type: message\/rfc822$/m);
    expect(content).toEqual(latin1(mail));
  });
});

describe("a message that is stored", () => {
  const importOne = async (body: Buffer, refuse?: Error) => {
    const f = fakeFolders(["INBOX"]);
    const stored: Buffer[] = [];
    const append = f.ctx.client.append.bind(f.ctx.client);
    f.ctx.client.append = async (...args) => {
      if (refuse) throw refuse;
      stored.push(args[1] as Buffer);
      return append(...args);
    };
    f.ctx.store.putUpload({ id: "U1", accountId: f.ctx.account.id, ctype: "message/rfc822", body });
    const mailboxIds = f.in("INBOX");
    const imported = await emailImport({ accountId: f.accountId, emails: { i: { blobId: "U1", mailboxIds } } }, f.ctx);
    const attachments = [{ blobId: "U1", type: "message/rfc822", name: "a.eml" }];
    const created = await emailSet({ accountId: f.accountId, create: { c: { mailboxIds, attachments } } } as never, f.ctx);
    return { imported, created, stored };
  };

  it("has CRLF line ends, imported or with an email attached to it", async () => {
    const { imported, stored } = await importOne(latin1(SIGNED));
    expect(stored[0]).toEqual(crlf(SIGNED));
    expect(imported.created?.i?.size).toBe(crlf(SIGNED).length);
    expect(stored[1]!.includes(crlf(SIGNED))).toBe(true);
  });

  it("keeps a CR in a line when it is imported", async () => {
    const { stored } = await importOne(latin1("Subject: odd\rX: y\nTo: z@example.org\r\n\nbody\r\r\n"));
    expect(stored[0]).toEqual(latin1("Subject: odd\rX: y\r\nTo: z@example.org\r\n\r\nbody\r\r\n"));
  });

  it("is imported as it is when its line ends can't be set without changing it", async () => {
    const mail = latin1("Content-Transfer-Encoding: binary\n\n\x01\n\x02");
    expect((await importOne(mail)).stored[0]).toEqual(mail);
  });

  it("says why the mail server refused it", async () => {
    const no = Object.assign(new Error("Command failed"), { responseStatus: "NO", responseText: "Message contains NUL characters" });
    const { imported, created } = await importOne(latin1("Subject: x\r\n\r\n\0"), no);
    expect(imported.notCreated?.i?.description).toContain("Message contains NUL characters");
    expect(created.notCreated?.c?.description).toContain("Message contains NUL characters");
  });
});
