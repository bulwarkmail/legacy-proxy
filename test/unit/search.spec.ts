import { describe, expect, it } from "vitest";
import { compileFilter, UnsupportedFilter } from "../../src/imap/search.js";

describe("Email/query filter compiler", () => {
  it("compiles a leaf condition", () => {
    expect(compileFilter({ subject: "hello" })).toEqual({ subject: "hello" });
  });
  it("maps JMAP `text` to IMAP TEXT, not BODY", () => {
    // JMAP text searches headers + body; IMAP BODY only searches the body.
    expect(compileFilter({ text: "needle" })).toEqual({ text: "needle" });
  });
  it("tokenizes multi-word `text` into per-token TEXT criteria via De Morgan", () => {
    // IMAP TEXT is substring-match: "Volkswagen News" as a single criterion
    // looks for that literal string and matches nothing. Each token must be its
    // own criterion, ANDed via ¬(¬a ∨ ¬b) since SearchObject can't carry two
    // `text` keys.
    expect(compileFilter({ text: "Volkswagen News" })).toEqual({
      not: { or: [{ not: { text: "Volkswagen" } }, { not: { text: "News" } }] },
    });
  });
  it("strips * and ? wildcards from `text` (IMAP would send them literally)", () => {
    expect(compileFilter({ text: "Volkswagen* News?" })).toEqual({
      not: { or: [{ not: { text: "Volkswagen" } }, { not: { text: "News" } }] },
    });
  });
  it("collapses to a single TEXT when only one token survives wildcard stripping", () => {
    expect(compileFilter({ text: "needle*" })).toEqual({ text: "needle" });
  });
  it("refuses a condition of wildcards only instead of matching every message", () => {
    expect(() => compileFilter({ text: "*" })).toThrow(UnsupportedFilter);
    expect(() =>
      compileFilter({ operator: "AND", conditions: [{ inMailbox: "m1" }, { subject: "?" }] }),
    ).toThrow(UnsupportedFilter);
  });
  it("compiles AND as merge", () => {
    expect(
      compileFilter({
        operator: "AND",
        conditions: [{ from: "alice@example.com" }, { hasKeyword: "$flagged" }],
      }),
    ).toEqual({ from: "alice@example.com", flagged: true });
  });
  it.each(["OR", "NOT"] as const)("refuses %s when a branch needs a local predicate", (operator) => {
    const conditions = [{ from: "alice", hasAttachment: true }, { subject: "invoice" }];
    expect(() => compileFilter({ operator, conditions })).toThrow(UnsupportedFilter);
    expect(() => compileFilter({ operator, conditions }, { dialect: "gmail" })).not.toThrow();
    const thread = { from: "alice", noneInThreadHaveKeyword: "$seen" };
    expect(() => compileFilter({ operator, conditions: [thread, { subject: "invoice" }] })).toThrow(UnsupportedFilter);
    expect(() => compileFilter({ operator, conditions: [{ someInThreadHaveKeyword: "$flagged" }, { subject: "invoice" }] })).toThrow(UnsupportedFilter);
    expect(() => compileFilter({ operator, conditions: [{ allInThreadHaveKeyword: "$seen" }, { subject: "invoice" }] })).toThrow(UnsupportedFilter);
    expect(() => compileFilter({ operator, conditions: [{ inMailbox: "m1" }, { subject: "invoice" }] })).toThrow(UnsupportedFilter);
    expect(() => compileFilter({ operator, conditions: [{ inMailboxOtherThan: ["m1"] }, { subject: "invoice" }] })).toThrow(UnsupportedFilter);
  });
  it("leaves top-level thread keyword filters to Email/query's post-filter", () => {
    expect(compileFilter({ someInThreadHaveKeyword: "$flagged" })).toEqual({});
    expect(compileFilter({ allInThreadHaveKeyword: "$seen" })).toEqual({});
    expect(compileFilter({ noneInThreadHaveKeyword: "$draft" })).toEqual({});
  });
  it("pads IMAP date bounds by two days and rejects before/after inside OR or NOT", () => {
    const compiled = compileFilter({ after: "2026-12-01T10:00:00Z", before: "2026-12-01T13:00:00Z" });
    expect((compiled.since as Date).toISOString()).toBe("2026-11-29T10:00:00.000Z");
    expect((compiled.before as Date).toISOString()).toBe("2026-12-03T13:00:00.000Z");
    expect(() => compileFilter({ operator: "OR", conditions: [{ before: "2026-12-01T13:00:00Z" }, { subject: "a" }] })).toThrow(UnsupportedFilter);
    expect(() => compileFilter({ operator: "NOT", conditions: [{ after: "2026-12-01T10:00:00Z" }] })).toThrow(UnsupportedFilter);
    expect(() => compileFilter({ before: "not-a-date" })).toThrow(expect.objectContaining({ type: "invalidArguments" }));
  });
  it("compiles OR", () => {
    const r = compileFilter({
      operator: "OR",
      conditions: [{ subject: "a" }, { subject: "b" }],
    }) as { or: unknown[] };
    expect(r.or).toHaveLength(2);
  });
  it("leaves hasAttachment to Email/query's post-filter on plain IMAP", () => {
    // IMAP SEARCH has no attachment criterion; emailQuery checks bodyStructure instead.
    expect(compileFilter({ subject: "a", hasAttachment: true })).toEqual({ subject: "a" });
    expect(compileFilter({ hasAttachment: true }, { dialect: "gmail" })).toEqual({ gmraw: "has:attachment" });
  });
  it("routes Gmail text through X-GM-RAW", () => {
    expect(compileFilter({ text: "tax 2024" }, { dialect: "gmail" })).toEqual({
      gmraw: 'tax 2024',
    });
  });
  it("combines Gmail header criteria into a single X-GM-RAW query", () => {
    const r = compileFilter(
      {
        operator: "AND",
        conditions: [{ from: "alice@example.com" }, { subject: "invoice" }],
      },
      { dialect: "gmail" },
    ) as { gmraw: string };
    expect(r.gmraw).toContain("from:alice@example.com");
    expect(r.gmraw).toContain("subject:invoice");
  });
  it("Gmail hasAttachment becomes has:attachment", () => {
    expect(compileFilter({ hasAttachment: true }, { dialect: "gmail" })).toEqual({
      gmraw: "has:attachment",
    });
    expect(compileFilter({ hasAttachment: false }, { dialect: "gmail" })).toEqual({
      gmraw: "-has:attachment",
    });
  });
});

describe("Bulwark search terms", () => {
  const gmail = { dialect: "gmail" } as const;

  it("keeps an explicitly quoted phrase as one term, without searching for the quotes", () => {
    expect(compileFilter({ text: '"annual report"' })).toEqual({ text: "annual report" });
    expect(compileFilter({ text: '"annual report"' }, gmail)).toEqual({ gmraw: '"annual report"' });
    expect(compileFilter({ subject: '"annual report"' })).toEqual({ subject: "annual report" });
    expect(compileFilter({ subject: '"annual report"' }, gmail)).toEqual({ gmraw: 'subject:"annual report"' });
  });

  it("keeps Gmail operators literal when splitting plain text", () => {
    expect(compileFilter({ text: "report OR from:alice -draft" }, gmail)).toEqual({
      gmraw: 'report "OR" "from:alice" "-draft"',
    });
  });

  it("retains each text condition regardless of the order of a prefix and a word", () => {
    for (const [a, b] of [["invo*", "paid"], ["paid", "invo*"]] as const) {
      const filter = { operator: "AND" as const, conditions: [{ text: a }, { text: b }, { notKeyword: "$seen" }] };
      expect(compileFilter(filter)).toEqual({
        unseen: true,
        not: { or: [a, b].map(word => ({ not: { text: word.replace("*", "") } })) },
      });
    }
  });

  it("combines a phrase, a multi-word condition and a folder exclusion", () => {
    const filter = { operator: "AND" as const, conditions: [
      { text: '"annual report"' }, { text: "tax paid" }, { inMailboxOtherThan: ["trash"] },
    ] };
    expect(compileFilter(filter, gmail)).toEqual({ gmraw: '"annual report" tax paid' });
    expect(compileFilter(filter)).toEqual({
      text: "annual report", not: { or: [{ not: { text: "tax" } }, { not: { text: "paid" } }] },
    });
  });

  it("splits a field's bare words like free text, and keeps its phrases together", () => {
    expect(compileFilter({ subject: "project plan" }, gmail)).toEqual({ gmraw: "subject:project subject:plan" });
    expect(compileFilter({ body: "project plan" }, gmail)).toEqual({ gmraw: "project plan" });
    expect(compileFilter({ subject: "invo*" })).toEqual({ subject: "invo" });
    expect(compileFilter({ subject: "project plan", from: "Alice Smith" })).toEqual({
      not: { or: [
        { not: { from: "Alice" } }, { not: { from: "Smith" } },
        { not: { subject: "project" } }, { not: { subject: "plan" } },
      ] },
    });
  });

  it("keeps repeated subject conditions separate", () => {
    expect(compileFilter({ operator: "AND", conditions: [
      { subject: '"project plan"' }, { subject: "draft" },
    ] })).toEqual({ not: { or: [{ not: { subject: "project plan" } }, { not: { subject: "draft" } }] } });
  });
});

it("preserves an existing NOT alongside repeated text criteria", () => {
  expect(compileFilter({ operator: "AND", conditions: [
    { text: "one" }, { text: "two" }, { text: "three four" },
  ] })).toEqual({
    not: { or: [
      { not: { text: "one" } },
      { not: { text: "two" } },
      { not: { not: { or: [{ not: { text: "three" } }, { not: { text: "four" } }] } } },
    ] },
  });
});

describe("message sizes", () => {
  it("searches from minSize on, which every message meets at 0", () => {
    expect(compileFilter({ minSize: 5000 })).toEqual({ larger: 4999 });
    expect(compileFilter({ minSize: 0 })).toEqual({ all: true });
  });

  it("searches below maxSize, which no message is at 0", () => {
    expect(compileFilter({ maxSize: 5000 })).toEqual({ smaller: 5000 });
    expect(compileFilter({ maxSize: 0 })).toEqual({ smaller: 1 });
  });

  it.each(["5", -1, 1.5])("refuses %j as a size", (size) => {
    for (const property of ["minSize", "maxSize"]) {
      expect(() => compileFilter({ [property]: size } as never)).toThrow(expect.objectContaining({ type: "invalidArguments" }));
    }
  });
});
