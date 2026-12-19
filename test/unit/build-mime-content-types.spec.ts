// Email/set create hands bodyValues, part properties and headers to
// nodemailer, which takes objects where JMAP has strings: a part's content
// given as {path} or {href} is read from that file or URL, and a header value
// given as {value, prepared} is written as raw header lines. Only strings get
// through; anything else refuses the create before MimeNode sees it.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildRfc822, checkEmailCreate, headerValues, isReservedHeader, type JmapEmailCreate } from "../../src/mapping/buildMime.js";
import type { JmapError } from "../../src/jmap/errors.js";

const MARKER = "local-file-marker-7f3a";
let dir: string;
let file: string;
let server: Server;
let url: string;
let requests = 0;

beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "buildmime-"));
  file = path.join(dir, "secret.txt");
  writeFileSync(file, MARKER);
  server = createServer((_req, res) => {
    requests++;
    res.end(MARKER);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});

afterAll(async () => {
  rmSync(dir, { recursive: true, force: true });
  await new Promise((resolve) => server.close(resolve));
});

const base = { from: [{ email: "a@example.org" }], to: [{ email: "b@example.org" }], subject: "s" };

async function refusal(create: unknown): Promise<JmapError> {
  try {
    const mime = await buildRfc822(create as JmapEmailCreate, "example.org");
    throw new Error(`built a message: ${mime.toString().slice(-200)}`);
  } catch (e) {
    return e as JmapError;
  }
}

describe("body values that aren't text", () => {
  it.each([
    ["a file path", () => ({ path: file })],
    ["a URL", () => ({ href: url })],
  ])("refuses %s as a bodyStructure part's value and reads nothing", async (_label, value) => {
    const before = requests;
    const e = await refusal({
      ...base,
      bodyStructure: { type: "text/plain", partId: "1" },
      bodyValues: { "1": { value: value() } },
    });
    expect(e.type).toBe("invalidProperties");
    expect(e.properties?.properties).toEqual(["bodyValues"]);
    expect(requests).toBe(before);
  });

  it("refuses them in the textBody form too", async () => {
    const e = await refusal({ ...base, textBody: [{ partId: "1" }], bodyValues: { "1": { value: { path: file } } } });
    expect(e.type).toBe("invalidProperties");
  });

  it("still builds text values", async () => {
    const mime = await buildRfc822(
      { ...base, bodyStructure: { type: "text/plain", partId: "1" }, bodyValues: { "1": { value: "Hallo" } } },
      "example.org",
    );
    expect(mime.toString()).toMatch(/\r\n\r\nHallo/);
  });
});

describe("other properties that reach nodemailer", () => {
  it.each<[string, Record<string, unknown>]>([
    ["headers", { headers: [{ name: "X-A", value: { value: "v\r\nX-Injected: 1", prepared: true } }] }],
    ["headers", { headers: [{ name: { key: "X-A" }, value: "v" }] }],
    ["subject", { subject: { value: "s\r\nX-Injected: 1", prepared: true } }],
    ["sentAt", { sentAt: 1 }],
    ["messageId", { messageId: [{ value: "x" }] }],
    ["inReplyTo", { inReplyTo: "x" }],
    ["references", { references: [1] }],
    ["bodyStructure", { bodyStructure: { type: { path: file } } }],
    ["bodyStructure", { bodyStructure: { type: "multipart/mixed", subParts: [{ type: "text/plain", name: ["a"] }] } }],
    ["bodyStructure", { bodyStructure: { type: "multipart/mixed", subParts: { 0: {} } } }],
    ["attachments", { textBody: [], attachments: [{ blobId: { path: file } }] }],
    ["bodyValues", { bodyValues: [] }],
  ])("refuses %s of the wrong type: %j", async (property, props) => {
    const e = await refusal({ ...base, ...props });
    expect(e.type).toBe("invalidProperties");
    expect(e.properties?.properties).toEqual([property]);
  });

  it("refuses an object blobId before any blob is read", () => {
    expect(() => checkEmailCreate({ ...base, bodyStructure: { type: "image/png", blobId: { path: file } } })).toThrow(
      expect.objectContaining({ type: "invalidProperties" }),
    );
  });
});

describe("header name normalization and validation", () => {
  it("treats padded or malformed reserved header names as reserved", () => {
    for (const name of [" From ", "\tBcc", "Content-Type ", "CONTENT-TRANSFER-ENCODING\t", "F rom", "Fr:om"]) {
      expect(isReservedHeader(name), JSON.stringify(name)).toBe(true);
    }
    expect(isReservedHeader(" X-Custom ")).toBe(false);
  });

  it("drops padded reserved headers instead of letting MimeNode normalize them", async () => {
    const mime = await buildRfc822(
      {
        ...base,
        headers: [
          { name: " From ", value: "other@example.net" },
          { name: "Content-Type ", value: "text/html" },
          { name: "\tBcc", value: "hidden@example.net" },
          { name: " X-Custom ", value: "ok" },
        ],
      },
      "example.org",
    );
    expect(headerValues(mime, "from")).toEqual([" a@example.org"]);
    expect(headerValues(mime, "bcc")).toEqual([]);
    expect(headerValues(mime, "content-type")).toHaveLength(1);
    expect(headerValues(mime, "x-custom")).toEqual([" ok"]);
  });

  it.each(["F rom", "Fr:om", "X-Bad\r\nFrom: other@example.net", "X-Ü"])(
    "refuses invalid header field name %j",
    async (name) => {
      const e = await refusal({ ...base, headers: [{ name, value: "v" }] });
      expect(e.type).toBe("invalidProperties");
      expect(e.properties?.properties).toEqual(["headers"]);
    },
  );
});
