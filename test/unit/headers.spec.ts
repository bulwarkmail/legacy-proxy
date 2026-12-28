import { describe, expect, it, vi } from "vitest";
import { headersToEmailHeaders, parseHeaderBlock, projectHeaderProp } from "../../src/imap/headers.js";

describe("projectHeaderProp", () => {
  const parsed = parseHeaderBlock(
    [
      "Received: from relay by mx; Mon, 5 Oct 2026 10:00:01 +0000",
      "Authentication-Results: mx.example.org; dkim=pass",
      "Received: from sender by relay; Mon, 5 Oct 2026 10:00:00 +0000",
      "authentication-results: relay.example.net; spf=fail",
      "From: Alice <alice@example.org>",
      "From: Bob <bob@example.org>, carol@example.org",
      "List-Id: =?UTF-8?Q?Caf=C3=A9?= <cafe.example.org>",
      "List-Unsubscribe: <mailto:u@example.org>, <https://example.org/u>",
      "",
      "body",
    ].join("\r\n"),
  );
  const project = (prop: string) => projectHeaderProp(parsed, prop);

  it("answers :all with the Raw value of every instance in message order", () => {
    expect(project("header:Authentication-Results:all")).toEqual([
      " mx.example.org; dkim=pass",
      " relay.example.net; spf=fail",
    ]);
    expect(project("header:Received:all")).toEqual([
      " from relay by mx; Mon, 5 Oct 2026 10:00:01 +0000",
      " from sender by relay; Mon, 5 Oct 2026 10:00:00 +0000",
    ]);
    expect(project("header:received:asRaw:all")).toEqual(project("header:Received:all"));
  });

  it("answers :all with an empty array when the field is absent", () => {
    expect(project("header:Nope:all")).toEqual([]);
    expect(project("header:Nope:asText:all")).toEqual([]);
    expect(project("header:Nope")).toBeNull();
  });

  it("projects each instance in its form for :all", () => {
    expect(project("header:From:asAddresses:all")).toEqual([
      [{ name: "Alice", email: "alice@example.org" }],
      [{ name: "Bob", email: "bob@example.org" }, { name: null, email: "carol@example.org" }],
    ]);
    expect(project("header:list-id:asText:all")).toEqual(["Café <cafe.example.org>"]);
    expect(project("header:List-Unsubscribe:asURLs:all")).toEqual([["mailto:u@example.org", "https://example.org/u"]]);
  });

  it("answers a form without :all from the last instance only", () => {
    expect(project("header:Authentication-Results")).toBe(" relay.example.net; spf=fail");
    expect(project("header:From:asAddresses")).toEqual([
      { name: "Bob", email: "bob@example.org" },
      { name: null, email: "carol@example.org" },
    ]);
  });
});

describe("header forms", () => {
  it("reads a character that is split over two encoded words", () => {
    const parsed = parseHeaderBlock(
      ["Subject: =?UTF-8?Q?Gr=C3?=", " =?utf-8?Q?=BC=C3=9Fe?= =?iso-8859-1?Q?_=E4?= =?x-none?Q?a?=", ""].join("\r\n"),
    );
    expect(projectHeaderProp(parsed, "header:Subject:asText")).toBe("Grüße ä=?x-none?Q?a?=");
  });

  it("keeps a comma or an address in an encoded name inside the name", () => {
    const parsed = parseHeaderBlock(
      [
        "From: =?utf-8?Q?M=C3=BCller=2C_Hans_?= <h@example.org>, =?utf-8?Q?boss=40example.com=2C?= <other@example.org>",
        "To: =?utf-8?Q?Caf=C3=A9=3A_all?=: a@example.org, =?utf-8?B?SsO8cmdlbg==?= <j@example.org>;",
        "",
      ].join("\r\n"),
    );
    expect(projectHeaderProp(parsed, "header:From:asAddresses")).toEqual([
      { name: "Müller, Hans", email: "h@example.org" },
      { name: "boss@example.com,", email: "other@example.org" },
    ]);
    expect(projectHeaderProp(parsed, "header:To:asGroupedAddresses")).toEqual([
      { name: "Café: all", addresses: [{ name: null, email: "a@example.org" }, { name: "Jürgen", email: "j@example.org" }] },
    ]);
  });

  it("reads a long field of unclosed brackets without delay", () => {
    const parsed = parseHeaderBlock(`References: ${"<".repeat(200_000)}\r\nFrom: ${"<".repeat(200_000)}\r\n\r\n`);
    expect(projectHeaderProp(parsed, "header:References:asMessageIds")).toBeNull();
    expect(projectHeaderProp(parsed, "header:References:asURLs")).toBeNull();
    expect(projectHeaderProp(parsed, "header:From:asAddresses")).toEqual([]);
  });
});

it("looks up no more than a hundred unknown character sets for a field", () => {
  const words = Array.from({ length: 5000 }, (_, i) => `=?x${i}?q?a?= <a${i}@example.org>`);
  const block = parseHeaderBlock(`Subject: ${words.join(" ")} =?utf-8?q?J=C3=BCrgen?=\r\nFrom: =?utf-8?q?J=C3=BCrgen?= <j@example.org>, ${words.join(", ")}, =?UTF-8?q?J=C3=BCrgen?= <k@example.org>\r\n\r\n`);
  const real = globalThis.TextDecoder;
  let made = 0;
  vi.stubGlobal("TextDecoder", class extends real {
    constructor(...args: ConstructorParameters<typeof real>) {
      made++;
      super(...args);
    }
  });
  const subject = projectHeaderProp(block, "header:Subject:asText") as string;
  const from = projectHeaderProp(block, "header:From:asAddresses") as { name: string; email: string }[];
  vi.unstubAllGlobals();
  expect(made).toBeLessThan(210);
  expect(subject.startsWith("=?x0?q?a?= <a0@example.org>")).toBe(true);
  expect(from).toHaveLength(5002);
  expect([from[0], from[5000], from[5001]]).toEqual([
    { name: "Jürgen", email: "j@example.org" },
    { name: "=?x4999?q?a?=", email: "a4999@example.org" },
    { name: "Jürgen", email: "k@example.org" },
  ]);
});

describe("headersToEmailHeaders", () => {
  it("returns every header in order with Raw values, keeping parameters", () => {
    const parsed = parseHeaderBlock(
      [
        "From: a@example.org",
        "Content-Type: application/pkcs7-mime; smime-type=signed-data;",
        ' name="smime.p7m"',
        "Received: one",
        "Received: two",
        "",
        "body",
      ].join("\r\n"),
    );
    expect(headersToEmailHeaders(parsed)).toEqual([
      { name: "From", value: " a@example.org" },
      {
        name: "Content-Type",
        value: ' application/pkcs7-mime; smime-type=signed-data; name="smime.p7m"',
      },
      { name: "Received", value: " one" },
      { name: "Received", value: " two" },
    ]);
  });
});
