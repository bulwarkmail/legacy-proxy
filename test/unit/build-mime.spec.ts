import { afterEach, describe, expect, it, vi } from "vitest";
import { simpleParser } from "mailparser";
import MimeNode from "nodemailer/lib/mime-node/index.js";
import { buildRfc822, headerProperties, headerValues, MissingBlobError, parseAddressList } from "../../src/mapping/buildMime.js";
import { emailSet } from "../../src/jmap/methods/email.js";
import type { JmapError } from "../../src/jmap/errors.js";
import { fakeFolders } from "./fake-folders.js";

const PNG = Buffer.from("89504e470d0a1a0a", "hex");
const blobs: Record<string, { body: Buffer; ctype: string }> = {
  Uimg: { body: PNG, ctype: "image/png" },
  Updf: { body: Buffer.from("%PDF-1.4"), ctype: "application/pdf" },
};
const getBlob = (id: string) => blobs[id] ?? null;

// The shape Bulwark sends: textBody / htmlBody plus an attachments list.
const base = {
  from: [{ email: "a@example.org" }],
  to: [{ email: "b@example.org" }],
  subject: "Bild",
  bodyValues: { text: { value: "Hallo" }, html: { value: '<p>Hallo <img src="cid:img1@webmail"></p>' } },
  textBody: [{ partId: "text", type: "text/plain" }],
  htmlBody: [{ partId: "html", type: "text/html" }],
};

describe("buildRfc822 attachments (RFC 8621 §4.6)", () => {
  it.each([
    ['Overview "Q4" 2026.bin'],
    ['"'],
    ["C:\\new\\report.pdf"],
    ['Größe "ß" 日本.txt'],
    ["a\r\nBcc: eve@evil.example\r\n.txt", "a Bcc: eve@evil.example .txt"],
  ])("keeps the file name %j", async (name, arrives = name) => {
    const mime = await buildRfc822({ ...base, attachments: [{ blobId: "Updf", type: "application/pdf", name, disposition: "attachment" }] } as never, "host", getBlob);
    const mail = await simpleParser(mime);
    expect(mail.attachments.map((a) => a.filename)).toEqual([arrives]);
    expect(mail.bcc).toBeUndefined();
  });

  it("keeps a body from a blob and an attachment from bodyValues", async () => {
    const mime = await buildRfc822({
      textBody: [{ blobId: "Ubody" }],
      attachments: [{ partId: "notes", name: "notes.txt", type: "text/plain" }],
      bodyValues: { notes: { value: "keep this" } },
    }, "example.org", () => ({ body: Buffer.from("body text"), ctype: "text/plain" }));
    const mail = await simpleParser(mime);
    expect(mail.text?.trim()).toBe("body text");
    expect(mail.attachments[0]?.content.toString()).toBe("keep this");
  });

  it("preloads textBody and htmlBody blobs in Email/set create", async () => {
    const f = fakeFolders(["Drafts"]);
    let stored = Buffer.alloc(0);
    const append = f.ctx.client.append.bind(f.ctx.client);
    f.ctx.client.append = async (dest, raw, ...rest) => {
      stored = raw as Buffer;
      return append(dest, raw, ...rest);
    };
    f.ctx.store.putUpload({ id: "Utxt", accountId: f.ctx.account.id, ctype: "text/plain", body: Buffer.from("plain blob") });
    f.ctx.store.putUpload({ id: "Uhtm", accountId: f.ctx.account.id, ctype: "text/html", body: Buffer.from("<p>html blob</p>") });
    const res = await emailSet({
      accountId: f.accountId,
      create: {
        d: {
          mailboxIds: f.in("Drafts"),
          textBody: [{ blobId: "Utxt" }],
          htmlBody: [{ blobId: "Uhtm" }],
          attachments: [{ partId: "notes", name: "notes.txt", type: "text/plain" }],
          bodyValues: { notes: { value: "keep this" } },
        },
      },
    }, f.ctx);
    expect(res.notCreated).toBeNull();
    const mail = await simpleParser(stored);
    expect(mail.text?.trim()).toBe("plain blob");
    expect(mail.html).toContain("<p>html blob</p>");
    expect(mail.attachments[0]?.content.toString()).toBe("keep this");
  });

  it("refuses an unresolved body part", async () => {
    await expect(buildRfc822({ htmlBody: [{ blobId: "gone" }] }, "example.org")).rejects.toBeInstanceOf(MissingBlobError);
    await expect(buildRfc822({ textBody: [{ partId: "gone" }] }, "example.org")).rejects.toMatchObject({ type: "invalidProperties" });
    await expect(buildRfc822({ attachments: [{ name: "empty.txt", type: "text/plain" }] }, "example.org")).rejects.toMatchObject({ type: "invalidProperties" });
  });

  it("puts inline images in multipart/related and files in multipart/mixed", async () => {
    const mime = (await buildRfc822({
      ...base,
      attachments: [
        { blobId: "Uimg", type: "image/png", name: "bild.png", disposition: "inline", cid: "img1@webmail" },
        { blobId: "Updf", type: "application/pdf", name: "doc.pdf", disposition: "attachment" },
      ],
    }, "example.org", getBlob)).toString();

    const types = [...mime.matchAll(/^Content-Type: ([\w/-]+)/gm)].map((m) => m[1]);
    expect(types).toEqual(["multipart/mixed", "multipart/related", "multipart/alternative", "text/plain", "text/html", "image/png", "application/pdf"]);
    expect(mime).toContain("Content-ID: <img1@webmail>");
    expect(mime).toMatch(/Content-Disposition: inline; filename=bild\.png/);
    expect(mime).toContain(PNG.toString("base64"));
    expect(mime).toContain(Buffer.from("%PDF-1.4").toString("base64"));
  });

  it("treats inline parts as plain attachments when there is no HTML", async () => {
    const mime = (await buildRfc822({
      ...base,
      htmlBody: null,
      attachments: [{ blobId: "Uimg", type: "image/png", name: "bild.png", disposition: "inline", cid: "img1@webmail" }],
    }, "example.org", getBlob)).toString();
    const types = [...mime.matchAll(/^Content-Type: ([\w/-]+)/gm)].map((m) => m[1]);
    expect(types).toEqual(["multipart/mixed", "text/plain", "image/png"]);
  });

  it.each([
    ["Windows-1252", Buffer.from("Gr\xfc\xdfe;1\n", "latin1"), null],
    ["UTF-8 with LF", Buffer.from("#!/bin/sh\necho Gr\u00fc\u00dfe\n"), "utf-8"],
  ])("sends a text file in %s byte for byte, with the charset it has", async (_label, body, charset) => {
    const raw = await buildRfc822(
      { ...base, attachments: [{ blobId: "Utxt", type: "text/csv", name: "a.csv", disposition: "attachment" }] },
      "example.org",
      () => ({ body, ctype: "text/csv" }),
    );
    const part = raw.toString("latin1").split(/\r\n--[^\r\n]*/).find((p) => /^Content-Type: text\/csv/m.test(p))!;
    const [head, content] = part.split("\r\n\r\n") as [string, string];
    expect(/charset=([\w-]+)/.exec(head)?.[1] ?? null).toBe(charset);
    expect(head).toContain("Content-Transfer-Encoding: base64");
    expect(Buffer.from(content, "base64").equals(body)).toBe(true);
  });

  it("fails instead of sending an empty part for an unknown blob", async () => {
    await expect(buildRfc822({
      ...base,
      attachments: [{ blobId: "Ugone", type: "image/png", disposition: "inline", cid: "x" }],
    }, "example.org", getBlob)).rejects.toBeInstanceOf(MissingBlobError);
  });
});

describe("buildRfc822 addresses", () => {
  afterEach(() => vi.restoreAllMocks());

  const build = (extra: Record<string, unknown>) =>
    buildRfc822({ from: [{ name: "Alice", email: "alice@corp.example" }], subject: "s", textBody: [{ partId: "1" }], bodyValues: { "1": { value: "hi" } }, ...extra }, "corp.example");
  const addresses = (raw: Buffer, header: string) =>
    headerValues(raw, header).flatMap(parseAddressList).map((e) => e.address);

  it.each([
    ["to", '"attacker@evil.example x"@corp.example'],
    ["to", "<attacker@evil.example>@corp.example"],
    ["to", "john smith@corp.example"],
    ["to", "a@corp.example <b@evil.example>"],
    ["cc", "a@corp.example, b@evil.example"],
    ["bcc", "team:a@corp.example"],
    ["replyTo", "a(b)@corp.example"],
    ["sender", '"x"@corp.example'],
    ["from", "alice@corp.example\r\nBcc: b@evil.example"],
    // Text without an "@" that holds address syntax or a line break.
    ["to", "<bob>"],
    ["to", '"bob"'],
    ["to", "team:"],
    ["to", "team: bob;"],
    ["to", "bob, carol"],
    ["cc", "bob\r\nBcc"],
    ["to", "bob carol"],
    ["to", "bob (work)"],
    ["to", "[bob]"],
  ])("refuses %s %j, naming the property and the address", async (property, email) => {
    const err = await build({ [property]: [{ name: "N", email }] }).catch((e: unknown) => e);
    // What the client gets as the SetError.
    const setError = (err as JmapError).toMethodError();
    expect(setError).toMatchObject({ type: "invalidProperties", properties: [property] });
    expect(setError.description).toContain(JSON.stringify(email));
  });

  it.each<[string, { name?: string; email: string }[], (string | null)[]]>([
    ["bob", [{ email: "bob" }], [null]],
    ["Bob Smith", [{ email: "Bob Smith" }], [null]],
    ["a display name and bob", [{ name: "Bob", email: "bob" }], [null]],
    ["a non-ASCII word", [{ email: "müller" }], [null]],
    ["a complete address and a half-typed one", [{ name: "Alice", email: "alice@corp.example" }, { email: "bo" }], ["alice@corp.example", null]],
    ["an empty string", [{ email: "" }], []],
  ])("saves a draft whose To holds %s, the half-typed text as no mailbox", async (_label, to, mailboxes) => {
    const raw = await build({ to });
    const read = headerValues(raw, "to").flatMap(parseAddressList);
    // A mailbox is an address with an "@"; half-typed text reads back as none.
    expect(read.map((e) => (e.address?.includes("@") ? e.address : null))).toEqual(mailboxes);
  });

  it("refuses an address property that isn't a list, and an email that isn't text", async () => {
    const setError = (p: Promise<unknown>) => p.catch((e: unknown) => (e as JmapError).toMethodError());
    expect(await setError(build({ to: "a@corp.example" }))).toMatchObject({ type: "invalidProperties", properties: ["to"] });
    expect(await setError(build({ cc: [{ email: 42 }] }))).toMatchObject({ type: "invalidProperties", properties: ["cc"] });
  });

  it.each([
    ["a comma", "Doe, Jane"],
    ["quotes and a backslash", 'a "b" \\ c'],
    ["non-ASCII and an @", "Jörg Müller @ Work"],
    ["what looks like an encoded word", "=?utf-8?Q?a=40evil.example?="],
    ["an emoji and a comma", "Team 🚀, Ops"],
    ["a line break", "a\r\nBcc: b@evil.example"],
    ["80 non-ASCII letters", "Ä".repeat(80)],
  ])("writes a display name with %s and keeps the mailbox", async (_label, name) => {
    const raw = await build({ to: [{ name, email: "jane@corp.example" }] });
    expect(addresses(raw, "to")).toEqual(["jane@corp.example"]);
    expect(addresses(raw, "bcc")).toEqual([]);
  });

  it("writes every address field, in order, as given", async () => {
    const many = Array.from({ length: 40 }, (_, i) => ({ name: `Person ${i}`, email: `p${i}@corp.example` }));
    const raw = await build({
      sender: [{ email: "alice@corp.example" }],
      to: many,
      cc: [{ email: "c@corp.example" }],
      bcc: [{ email: "h@corp.example" }],
      replyTo: [{ name: "R", email: "r@corp.example" }],
    });
    expect(addresses(raw, "from")).toEqual(["alice@corp.example"]);
    expect(addresses(raw, "sender")).toEqual(["alice@corp.example"]);
    expect(addresses(raw, "to")).toEqual(many.map((m) => m.email));
    expect(addresses(raw, "cc")).toEqual(["c@corp.example"]);
    expect(addresses(raw, "bcc")).toEqual(["h@corp.example"]);
    expect(addresses(raw, "reply-to")).toEqual(["r@corp.example"]);
  });

  it("takes the domain in any case or IDN form as the same mailbox", async () => {
    const raw = await build({ to: [{ email: "Bob@Bücher.Example" }, { email: "a@[192.0.2.1]" }] });
    expect(addresses(raw, "to")).toEqual(["Bob@xn--bcher-kva.example", "a@[192.0.2.1]"]);
  });

  it("refuses a message whose address header doesn't read back as what it was given", async () => {
    // Stands for any MimeNode version that writes an address differently.
    vi.spyOn(MimeNode.prototype as unknown as { _convertAddresses: (a: unknown) => string }, "_convertAddresses").mockReturnValue(
      "other@evil.example",
    );
    await expect(build({ to: [{ email: "jane@corp.example" }] })).rejects.toMatchObject({ type: "invalidProperties" });
  });
});

it("writes only CRLF line endings, whatever the body text has", async () => {
  const text = "one\ntwo\r\nthree \u00fc\n";
  const forms = [
    { textBody: [{ partId: "1" }] },
    { htmlBody: [{ partId: "1" }] },
    { textBody: [{ partId: "1" }], htmlBody: [{ partId: "1" }] },
    { bodyStructure: { type: "text/plain", partId: "1" } },
  ];
  for (const form of forms) {
    const { from, to, subject } = base;
    const raw = (await buildRfc822({ from, to, subject, ...form, bodyValues: { "1": { value: text } } }, "example.org")).toString("latin1");
    expect(raw.replaceAll("\r\n", "")).not.toMatch(/[\r\n]/);
    expect(raw).toContain("one\r\ntwo\r\nthree");
  }
});

describe("header:<Name> properties of a create", () => {
  it("writes them into the message", async () => {
    const headers = headerProperties({
      "header:Disposition-Notification-To:asText": "a@example.org",
      "header:X-Priority:asText": "1 (Highest)",
      "header:X-Label:asRaw": 'marking="C";\r\n fgcolor=#000000',
      "header:X-Tag:asText:all": ["one", "two"],
      "header:X-None:asText": null,
      subject: "s",
    });
    const raw = await buildRfc822({ ...base, headers }, "example.org");
    const read = (name: string) => headerValues(raw, name).map((v) => v.trim());
    expect(read("disposition-notification-to")).toEqual(["a@example.org"]);
    expect(read("x-priority")).toEqual(["1 (Highest)"]);
    expect(read("x-label")).toEqual(['marking="C"; fgcolor=#000000']);
    expect(read("x-tag")).toEqual(["one", "two"]);
  });

  it.each<[string, unknown]>([
    ["header:X-A:asDate", "2026-01-01T00:00:00Z"],
    ["header:Subject:asText", "s"],
    ["header:X-A:asText", "v\r\nX-B: 1"],
    ["header:X-A:asRaw", "v\nX-B: 1"],
    ["header:X-A:asText", 1],
    ["header:X-A:asText:all", "v"],
    ["header:Disposition-Notification-To:asText", "nobody"],
  ])("refuses %s with %j, naming the property", (property, value) => {
    expect(() => headerProperties({ [property]: value })).toThrow(
      expect.objectContaining({ type: "invalidProperties", properties: { properties: [property] } }),
    );
  });
});
