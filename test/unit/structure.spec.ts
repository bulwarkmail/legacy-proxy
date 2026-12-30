import { describe, expect, it } from "vitest";
import { decodedSize, selectBodies, structureToBodyParts } from "../../src/mapping/structure.js";

describe("body part selection (RFC 8621 §4.1.4)", () => {
  it("picks alternative parts and orders them", () => {
    const parsed = structureToBodyParts(
      {
        type: "multipart/alternative",
        part: "1",
        childNodes: [
          { type: "text/plain", part: "1.1", size: 10 },
          { type: "text/html", part: "1.2", size: 20 },
        ],
      } as never,
      (p) => (p ? `blob:${p}` : "blob:root"),
    );
    const sel = selectBodies(parsed);
    expect(sel.textBody.map((p) => p.partId)).toEqual(["1.1"]);
    expect(sel.htmlBody.map((p) => p.partId)).toEqual(["1.2"]);
    expect(sel.attachments).toEqual([]);
    expect(sel.hasAttachment).toBe(false);
  });

  it("treats non-text leaves as attachments", () => {
    const parsed = structureToBodyParts(
      {
        type: "multipart/mixed",
        part: "1",
        childNodes: [
          { type: "text/plain", part: "1.1", size: 10 },
          {
            type: "application/pdf",
            part: "1.2",
            size: 999,
            disposition: "attachment",
            dispositionParameters: { filename: "x.pdf" },
          },
        ],
      } as never,
      (p) => (p ? `blob:${p}` : "blob:root"),
    );
    const sel = selectBodies(parsed);
    expect(sel.attachments.length).toBe(1);
    expect(sel.attachments[0]!.name).toBe("x.pdf");
    expect(sel.hasAttachment).toBe(true);
  });

  it("lists named text files and other parts of an alternative as attachments", () => {
    const parsed = structureToBodyParts(
      {
        type: "multipart/mixed",
        childNodes: [
          {
            type: "multipart/alternative",
            part: "1",
            childNodes: [
              { type: "text/plain", part: "1.1", size: 10 },
              { type: "text/html", part: "1.2", size: 20, parameters: { name: "mail.html" } },
              { type: "application/pdf", part: "1.3", size: 30 },
            ],
          },
          { type: "text/plain", part: "2", size: 10, disposition: "inline", dispositionParameters: { filename: "a.log" } },
          { type: "text/csv", part: "3", size: 10, disposition: "inline", dispositionParameters: { filename: "a.csv" } },
          { type: "text/plain", part: "4", size: 10 },
        ],
      },
      () => "b",
    );
    const sel = selectBodies(parsed);
    // The unnamed text at the end is a list footer, not a file.
    expect(sel.textBody.map((p) => p.partId)).toEqual(["1.1", "4"]);
    expect(sel.htmlBody.map((p) => p.partId)).toEqual(["1.2"]);
    expect(sel.attachments.map((p) => p.partId)).toEqual(["1.3", "2", "3"]);
  });

  it("lists an attached email as one attachment and keeps its text out of the body", () => {
    const parsed = structureToBodyParts(
      {
        type: "multipart/mixed",
        childNodes: [
          { type: "text/plain", part: "1", size: 10 },
          {
            type: "message/rfc822",
            part: "2",
            size: 500,
            childNodes: [
              { type: "text/plain", part: "2.1", size: 10 },
              { type: "text/html", part: "2.2", size: 20 },
            ],
          },
        ],
      },
      (p) => `blob:${p}`,
    );
    const sel = selectBodies(parsed);
    expect(sel.textBody.map((p) => p.partId)).toEqual(["1"]);
    expect(sel.htmlBody).toEqual([]);
    expect(sel.attachments.map((p) => [p.partId, p.blobId, p.subParts])).toEqual([["2", "blob:2", null]]);
  });

  it("numbers children of a root multipart from 1 when part ids are omitted", () => {
    const parsed = structureToBodyParts(
      {
        type: "multipart/mixed",
        childNodes: [
          {
            type: "multipart/alternative",
            childNodes: [
              { type: "text/plain", size: 10 },
              { type: "text/html", size: 20 },
            ],
          },
          { type: "application/pdf", size: 30 },
        ],
      },
      (p) => (p ? `blob:${p}` : null),
    );
    const sel = selectBodies(parsed);
    expect(parsed.partId).toBeNull();
    expect(sel.textBody.map((p) => p.partId)).toEqual(["1.1"]);
    expect(sel.htmlBody.map((p) => p.partId)).toEqual(["1.2"]);
    expect(sel.attachments.map((p) => [p.partId, p.blobId])).toEqual([["2", "blob:2"]]);
  });
});

describe("part size after transfer decoding (RFC 8621 §4.1.4)", () => {
  // Encode like a mail client: base64, 76-character lines joined by CRLF.
  const encodedSize = (bytes: number) => {
    const b64 = Buffer.alloc(bytes, 0x41).toString("base64");
    return (b64.match(/.{1,76}/g) ?? []).join("\r\n").length;
  };

  it.each([1, 2, 3, 57, 58, 1000, 42635, 1_000_001])("puts a base64 part of %i bytes within 2 bytes", (bytes) => {
    const parsed = structureToBodyParts(
      { type: "application/pdf", part: "1", size: encodedSize(bytes), encoding: "base64" } as never,
      () => "b",
    );
    expect(parsed.size - bytes).toBeGreaterThanOrEqual(0);
    expect(parsed.size - bytes).toBeLessThanOrEqual(2);
  });

  it("matches what a server reported for a 42,635-byte PDF", () => {
    // BODYSTRUCTURE said 58342 for a 42635-byte PDF.
    expect(decodedSize(58342, "BASE64")).toBe(42636);
  });

  it("leaves other encodings alone", () => {
    expect(decodedSize(1234, "7bit")).toBe(1234);
    expect(decodedSize(1234, "quoted-printable")).toBe(1234);
    expect(decodedSize(1234, null)).toBe(1234);
  });
});
