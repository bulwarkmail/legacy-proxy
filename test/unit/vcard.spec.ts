import { describe, expect, it } from "vitest";
import { parseLine, parseVCards, serializeVCard, fold, escapeValue, unmanagedLines, unstoredProps } from "../../src/carddav/vcard.js";

describe("parseVCards", () => {
  it("parses a vCard 4.0 with name, email, phone, org, address", () => {
    const text = [
      "BEGIN:VCARD",
      "VERSION:4.0",
      "UID:urn:uuid:42",
      "FN:Sophie Müller",
      "N:Müller;Sophie;;;",
      "EMAIL;TYPE=work:sophie@eurotech.example",
      "TEL;TYPE=cell:+49 30 8844 2200",
      "ORG:EuroTech GmbH",
      "TITLE:Frontend Lead",
      "ADR;TYPE=work:;;Kurfürstendamm 42;Berlin;;10719;Germany",
      "NOTE:Always brings Kuchen.",
      "END:VCARD",
    ].join("\r\n");
    const [c] = parseVCards(text);
    expect(c).toBeDefined();
    expect(c!.uid).toBe("urn:uuid:42");
    expect(c!.name?.full).toBe("Sophie Müller");
    expect(c!.name?.components).toEqual(
      expect.arrayContaining([
        { kind: "surname", value: "Müller" },
        { kind: "given", value: "Sophie" },
      ]),
    );
    expect(Object.values(c!.emails ?? {})[0]).toMatchObject({
      address: "sophie@eurotech.example",
      contexts: { work: true },
    });
    expect(Object.values(c!.phones ?? {})[0]).toMatchObject({
      number: "+49 30 8844 2200",
      features: { mobile: true },
    });
    expect(Object.values(c!.organizations ?? {})[0]).toEqual({ name: "EuroTech GmbH" });
    expect(Object.values(c!.titles ?? {})[0]).toEqual({ name: "Frontend Lead", kind: "title" });
    const addr = Object.values(c!.addresses ?? {})[0];
    expect(addr?.locality).toBe("Berlin");
    expect(addr?.country).toBe("Germany");
    expect(addr?.contexts).toEqual({ work: true });
    expect(Object.values(c!.notes ?? {})[0]?.note).toBe("Always brings Kuchen.");
  });

  it("unfolds soft-wrapped lines per RFC 6350 §3.2", () => {
    const text = [
      "BEGIN:VCARD",
      "VERSION:3.0",
      "UID:1",
      "FN:Long",
      "NOTE:line one",
      " continued",
      "END:VCARD",
    ].join("\r\n");
    const [c] = parseVCards(text);
    expect(Object.values(c!.notes ?? {})[0]?.note).toBe("line onecontinued");
  });

  it("parses multiple vCards in one body", () => {
    const text = [
      "BEGIN:VCARD",
      "VERSION:3.0",
      "UID:a",
      "FN:Alice",
      "END:VCARD",
      "BEGIN:VCARD",
      "VERSION:3.0",
      "UID:b",
      "FN:Bob",
      "END:VCARD",
    ].join("\r\n");
    const cards = parseVCards(text);
    expect(cards.map((c) => c.uid)).toEqual(["a", "b"]);
    expect(cards.map((c) => c.name?.full)).toEqual(["Alice", "Bob"]);
  });

  it("synthesises a UID when the vCard omits one", () => {
    const text = [
      "BEGIN:VCARD",
      "VERSION:3.0",
      "FN:NoUID",
      "EMAIL:nouid@x.io",
      "END:VCARD",
    ].join("\r\n");
    const [c] = parseVCards(text);
    expect(c!.uid).toMatch(/^urn:vcard:/);
  });

  it("treats KIND:group as kind=group", () => {
    const text = [
      "BEGIN:VCARD",
      "VERSION:4.0",
      "UID:g1",
      "KIND:group",
      "FN:Family",
      "END:VCARD",
    ].join("\r\n");
    const [c] = parseVCards(text);
    expect(c!.kind).toBe("group");
  });

  it("decodes escaped commas, semicolons and newlines in values", () => {
    const text = [
      "BEGIN:VCARD",
      "VERSION:4.0",
      "UID:e",
      "FN:Esc",
      "NOTE:line1\\nline2\\, more\\; here",
      "END:VCARD",
    ].join("\r\n");
    const [c] = parseVCards(text);
    expect(Object.values(c!.notes ?? {})[0]?.note).toBe("line1\nline2, more; here");
  });

  it("reads MEMBER lines into members for group cards", () => {
    const text = [
      "BEGIN:VCARD",
      "VERSION:4.0",
      "UID:g",
      "KIND:group",
      "FN:Team",
      "MEMBER:urn:uuid:a",
      "X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:b",
      "END:VCARD",
    ].join("\r\n");
    const [c] = parseVCards(text);
    expect(c!.members).toEqual({ "urn:uuid:a": true, "urn:uuid:b": true });
  });
});

const card = (version: string, ...lines: string[]) => ["BEGIN:VCARD", `VERSION:${version}`, "UID:p", "FN:P", "N:P;;;;", ...lines, "END:VCARD"].join("\r\n");
const linesOf = (text: string) => text.replace(/\r\n /g, "").split("\r\n");

describe("serializeVCard", () => {
  it("emits a vCard 4.0 that parses back to the same JSContact", () => {
    const card = {
      uid: "urn:uuid:rt",
      kind: "individual" as const,
      name: {
        full: "Dr. Sophie Müller",
        components: [
          { kind: "prefix" as const, value: "Dr." },
          { kind: "given" as const, value: "Sophie" },
          { kind: "surname" as const, value: "Müller" },
        ],
      },
      nicknames: { n1: { name: "Soph" } },
      emails: { e1: { address: "sophie@eurotech.example", contexts: { work: true }, pref: 1 } },
      phones: { p1: { number: "+49 30 8844 2200", contexts: { private: true }, features: { mobile: true } } },
      organizations: { o1: { name: "EuroTech GmbH", units: [{ name: "R&D" }] } },
      titles: { t1: { name: "Frontend Lead", kind: "title" as const }, t2: { name: "Mentor", kind: "role" as const } },
      addresses: {
        a1: {
          contexts: { work: true },
          street: "Kurfürstendamm 42",
          locality: "Berlin",
          postcode: "10719",
          country: "Germany",
        },
      },
      notes: { n1: { note: "Always brings Kuchen; and coffee, too.\nSecond line." } },
      links: { l1: { uri: "https://example.test/sophie", kind: "generic" as const } },
      anniversaries: { b1: { kind: "birth" as const, date: "19900412" } },
    };
    const text = serializeVCard(card, { rev: "20260820T000000Z" });
    expect(text.startsWith("BEGIN:VCARD\r\nVERSION:4.0\r\n")).toBe(true);
    expect(text.endsWith("END:VCARD\r\n")).toBe(true);
    expect(text).toContain("N:Müller;Sophie;;Dr.;");
    expect(text).toContain("EMAIL;TYPE=work;PREF=1:sophie@eurotech.example");
    expect(text).toContain("TEL;TYPE=home,cell:+49 30 8844 2200");
    expect(text).toContain("ORG:EuroTech GmbH;R&D");
    expect(text).toContain("ROLE:Mentor");
    expect(text).toContain("ADR;TYPE=work:;;Kurfürstendamm 42;Berlin;;10719;Germany");
    expect(text).toContain("NOTE:Always brings Kuchen\\; and coffee\\, too.\\nSecond line.");
    expect(text).toContain("BDAY:19900412");
    expect(text).toContain("REV:20260820T000000Z");

    const [back] = parseVCards(text);
    expect(back!.uid).toBe(card.uid);
    // Components come back in N-field order (surname first), not input order.
    expect(back!.name?.full).toBe(card.name.full);
    expect(back!.name?.components).toHaveLength(card.name.components.length);
    expect(back!.name?.components).toEqual(expect.arrayContaining(card.name.components));
    expect(back!.emails).toEqual(card.emails);
    expect(back!.phones).toEqual(card.phones);
    expect(back!.organizations).toEqual(card.organizations);
    expect(back!.titles).toEqual(card.titles);
    expect(Object.values(back!.addresses!)[0]).toMatchObject({
      street: "Kurfürstendamm 42",
      locality: "Berlin",
      postcode: "10719",
      country: "Germany",
      contexts: { work: true },
    });
    expect(back!.notes).toEqual(card.notes);
    expect(back!.links).toEqual(card.links);
    expect(back!.anniversaries).toEqual({ b1: { kind: "birth", date: { "@type": "PartialDate", year: 1990, month: 4, day: 12 } } });
    expect(back!.nicknames).toEqual(card.nicknames);
  });

  it("keeps dates, address parts and phone details through a parse and a write", () => {
    const lines = [
      "ANNIVERSARY:20100612",
      "ANNIVERSARY;X-KIND=other:20150101",
      "DEATHDATE:20200102",
      'ADR;TYPE=home;PREF=2;LABEL="Hauptstr. 1^nBerlin, Mitte":PO 12;Apt 4;Hauptstr. 1;Berlin;;10115;Germany',
      "TEL;TYPE=work,pager;PREF=1:+49 30 1",
    ];
    const [c] = parseVCards(["BEGIN:VCARD", "VERSION:4.0", "UID:k", "FN:K", ...lines, "TEL;TYPE=CELL,pref:+49 30 2", "END:VCARD"].join("\r\n"));
    expect(Object.values(c!.anniversaries!).map((a) => a.kind)).toEqual(["wedding", "other", "death"]);
    expect(c!.addresses!["a1"]).toMatchObject({
      full: "Hauptstr. 1\nBerlin, Mitte",
      pref: 2,
      components: expect.arrayContaining([
        { kind: "postOfficeBox", value: "PO 12" },
        { kind: "apartment", value: "Apt 4" },
      ]),
    });
    expect(c!.phones!["p1"]).toEqual({ number: "+49 30 1", contexts: { work: true }, features: { pager: true }, pref: 1 });
    const back = serializeVCard(c!).replace(/\r\n /g, "").split("\r\n");
    for (const line of [...lines, "TEL;TYPE=cell;PREF=1:+49 30 2"]) expect(back).toContain(line);
  });

  it("reads several types in one pair of quotes", () => {
    const [c] = parseVCards(card("4.0", 'TEL;TYPE="voice,home";VALUE=uri:tel:+49-30-1', 'EMAIL;TYPE="work,x":a@b.test'));
    expect(c!.phones!["p1"]).toMatchObject({ contexts: { private: true }, features: { voice: true } });
    expect(c!.emails!["e1"]).toMatchObject({ contexts: { work: true } });
  });

  // What the card says, what clients get, and the card after the date came back from one.
  it.each<[string, unknown, string?]>([
    ["BDAY:20000229", { "@type": "PartialDate", year: 2000, month: 2, day: 29 }],
    ["BDAY;VALUE=date:2000-02-29", { "@type": "PartialDate", year: 2000, month: 2, day: 29 }, "BDAY:20000229"],
    ["BDAY:2000-02", { "@type": "PartialDate", year: 2000, month: 2 }],
    ["BDAY:2000", { "@type": "PartialDate", year: 2000 }],
    ["BDAY:--0229", { "@type": "PartialDate", month: 2, day: 29 }],
    ["BDAY:--02", { "@type": "PartialDate", month: 2 }],
    ["BDAY:---29", { "@type": "PartialDate", day: 29 }],
    ["BDAY;X-APPLE-OMIT-YEAR=1604:1604-02-29", { "@type": "PartialDate", month: 2, day: 29 }, "BDAY:--0229"],
    ["BDAY:20000229T230000Z", { "@type": "Timestamp", utc: "2000-02-29T23:00:00Z" }],
    // No day before in UTC.
    ["BDAY:20000229T003000+0200", { "@type": "PartialDate", year: 2000, month: 2, day: 29 }, "BDAY:20000229"],
    ["BDAY:20001329", "20001329", "BDAY;VALUE=text:20001329"],
    ["BDAY;VALUE=text:circa 1800\\, May", "circa 1800, May"],
    ["BDAY;VALUE=text:1943 (vermutlich)", "1943 (vermutlich)"],
    // As a 3.0 card has it, see below.
    ["BDAY;VALUE=text:2000-02", { "@type": "PartialDate", year: 2000, month: 2 }, "BDAY:2000-02"],
  ])("hands out %s as a date of JSContact", (line, date, after = line) => {
    const [c] = parseVCards(card("4.0", line));
    expect(c!.anniversaries).toEqual({ b1: { kind: "birth", date } });
    expect(linesOf(serializeVCard(c!))).toContain(after);
    // One that nobody changed stays as it was written.
    expect(linesOf(serializeVCard(c!, { preserveFrom: card("4.0", line) }))).toContain(line);
  });

  // A 3.0 card has no dates with parts left out, and Cyrus refuses the card for one.
  it.each<[object | string, string]>([
    [{ month: 2, day: 28 }, ";X-APPLE-OMIT-YEAR=1604:1604-02-28"],
    ["--0228", ";X-APPLE-OMIT-YEAR=1604:1604-02-28"],
    [{ year: 2010, month: 5 }, ";VALUE=text:2010-05"],
    [{ year: 2010 }, ";VALUE=text:2010"],
    [{ month: 2 }, ";VALUE=text:--02"],
    [{ day: 28 }, ";VALUE=text:---28"],
    [{ year: 2010, month: 5, day: 3 }, ":20100503"],
    ["circa 1800", ";VALUE=text:circa 1800"],
  ])("writes %j into a 3.0 card so that servers take it, and reads the same", (date, line) => {
    const stored = card("3.0", "NOTE:x");
    const kinds = { b1: "birth", w1: "wedding", d1: "death" } as const;
    const anniversaries = Object.fromEntries(Object.entries(kinds).map(([id, kind]) => [id, { kind, date }]));
    const text = serializeVCard({ ...parseVCards(stored)[0]!, anniversaries } as never, { preserveFrom: stored });
    expect(linesOf(text).filter((l) => /^(BDAY|ANNIV|DEATH)/.test(l)).sort()).toEqual([`ANNIVERSARY${line}`, `BDAY${line}`, `DEATHDATE${line}`]);
    const read = parseVCards(text)[0]!.anniversaries!;
    for (const { date: d } of Object.values(read)) expect(d).toEqual(date === "circa 1800" ? date : { "@type": "PartialDate", ...(typeof date === "string" ? { month: 2, day: 28 } : date) });
  });

  it.each([
    ["20261226T190503Z", "2026-12-26T19:05:03Z"],
    ["2026-12-26T19:05:03.5Z", "2026-12-26T19:05:03Z"],
    ["20261226T200503+0100", "2026-12-26T19:05:03Z"],
    ["20261226T190503", "2026-12-26T19:05:03Z"],
    ["2026-12-26", "2026-12-26T00:00:00Z"],
    ["yesterday", undefined],
  ])("says when a card was changed (%s) as a UTC date", (rev, updated) => {
    expect(parseVCards(card("3.0", `REV:${rev}`))[0]!.updated).toBe(updated);
  });

  it("keeps semicolons and quotes inside a name, company or address field", () => {
    const [c] = parseVCards(
      serializeVCard({
        uid: "s",
        name: { full: "S", components: [{ kind: "surname", value: 'O"Neil; Jr' }, { kind: "given", value: "Sam" }] },
        organizations: { o: { name: "Smith; Sons", units: [{ name: "R&D" }] } },
        addresses: { a: { components: [{ kind: "name", value: "Hof 1; Tor 2" }, { kind: "locality", value: "Berlin" }] } },
      }),
    );
    expect(c!.name?.components).toEqual([{ kind: "surname", value: 'O"Neil; Jr' }, { kind: "given", value: "Sam" }]);
    expect(c!.organizations).toEqual({ o1: { name: "Smith; Sons", units: [{ name: "R&D" }] } });
    expect(c!.addresses!["a1"]).toMatchObject({ street: "Hof 1; Tor 2", locality: "Berlin" });
  });

  // A long value, so that its line is folded.
  const PIXEL = "iVBORw0K".repeat(20);

  it.each([
    ["3.0", [
      `PHOTO;ENCODING=b;TYPE=JPEG:${PIXEL}`,
      `item1.PHOTO;X-ABCROP-RECTANGLE=ABClipRect_1&0&0&9&9&x==;type=png;encoding=B:${PIXEL}`,
      "item1.X-ABLabel:Portrait",
      "PHOTO;VALUE=uri:https://example.test/a.jpg",
      `LOGO;TYPE=PNG;ENCODING=BASE64:${PIXEL}`,
      "item2.LOGO;VALUE=uri;TYPE=PNG:https://example.test/logo.png",
      `SOUND;TYPE=BASIC;ENCODING=b:${PIXEL}`,
      `KEY;ENCODING=b;TYPE=X509:${PIXEL}`,
      "item3.KEY;TYPE=PGP;X-OWN=1:mQENBF+a/b=",
    ]],
    ["4.0", [
      `PHOTO;PREF=1;ALTID=1:data:image/jpeg;base64,${PIXEL}`,
      `item1.PHOTO;ENCODING=b;TYPE=JPEG:${PIXEL}`,
      "LOGO;MEDIATYPE=image/png:https://example.test/logo.png",
      "KEY;MEDIATYPE=application/pgp-keys:https://example.test/key.asc",
    ]],
  ])("keeps the version of a %s card and its files as they are when something else changes", (version, files) => {
    const stored = card(version, ...files, "NOTE:old");
    const text = serializeVCard({ ...parseVCards(stored)[0]!, notes: { n1: { note: "new" } } }, { preserveFrom: stored });
    const out = linesOf(text);
    expect(out).toContain(`VERSION:${version}`);
    expect(out).toContain("NOTE:new");
    expect(out.filter((l) => /^(item\d\.)?(PHOTO|LOGO|SOUND|KEY|X-ABLabel)\b/.test(l))).toEqual(files);
  });

  const iphone = [
    "item1.TEL;type=pref:+49 30 1", "item1.X-ABLabel:Büro",
    "TEL;type=CELL;type=VOICE;X-OWN=1:+49 170 1",
    "item2.ADR;type=HOME:;;Hof 1;Berlin;;10115;Germany", "item2.X-ABADR:de",
    "item3.URL;type=pref:https://example.test/", "item3.X-ABLabel:_$!<HomePage>!$_",
    "item4.EMAIL;type=INTERNET:x@example.test", "item4.X-ABLabel:Verein",
    "BDAY;VALUE=date;X-APPLE-OMIT-YEAR=1604:1604-06-21",
    `item5.PHOTO;ENCODING=b;TYPE=JPEG;X-ABCROP-RECTANGLE=ABClipRect_1&0&0&9&9&x==:${PIXEL}`, "item5.X-ABLabel:Porträt",
    "item6.X-ABDATE;type=pref:2010-01-01", "item6.X-ABLabel:_$!<Anniversary>!$_",
  ];
  // Without what every save writes anew.
  const rest = (text: string) => linesOf(text).filter((l) => l && !/^(BEGIN|END|VERSION|PRODID|REV|UID|FN|N):/.test(l)).sort();
  const edited = (stored: string, change: (c: ReturnType<typeof parseVCards>[number]) => void) => {
    const c = parseVCards(stored)[0]!;
    change(c);
    return rest(serializeVCard(c, { preserveFrom: stored }));
  };

  it.each([
    ["3.0", iphone],
    ["4.0", [
      "TEL;VALUE=uri;TYPE=cell;PREF=1:tel:+49-170-1", "item1.TEL;VALUE=uri:tel:+49-30-1", "item1.X-ABLabel:Büro",
      "EMAIL;TYPE=work;ALTID=1:x@example.test", 'ADR;GEO="geo:1,2";LABEL="Hof 1":;;Hof 1;Berlin;;;', "NICKNAME;LANGUAGE=de:Ada,Adi",
    ]],
  ])("keeps every line of a %s card that didn't change", (version, lines) => {
    expect(edited(card(version, ...lines), (c) => { c.notes = { n1: { note: "new" } }; })).toEqual([...lines, "NOTE:new"].sort());
  });

  it("keeps the label of a changed entry and takes that of a removed one along", () => {
    const stored = card("3.0", ...iphone);
    const without = (...gone: string[]) => iphone.filter((l) => !gone.some((g) => l.startsWith(g)));
    expect(edited(stored, (c) => { c.phones!["p1"]!.number = "+49 30 2"; }))
      .toEqual([...without("item1.TEL"), "item1.TEL;TYPE=pref:+49 30 2"].sort());
    expect(edited(stored, (c) => { delete c.phones!["p1"]; })).toEqual(without("item1.").sort());
    expect(edited(stored, (c) => { delete c.media; delete c.emails; })).toEqual(without("item4.", "item5.").sort());
    expect(edited(stored, (c) => { c.phones = { p3: { number: "+49 30 3" } }; })).toEqual([...without("item1.", "TEL"), "TEL:+49 30 3"].sort());
  });

  it.each(["3.0", "4.0"])("keeps line breaks in stored text when editing a %s card", (version) => {
    const birthday = "BDAY;X-APPLE-OMIT-YEAR=1604:1604-06-21";
    const stored = card(version, "NOTE:first\rsecond", "X-DETAIL:a\rb", birthday, "item1.TEL:+49 30 1", "item1.X-ABLabel:Büro");
    const contact = parseVCards(stored)[0]!;
    contact.name!.full = "New name";
    const text = serializeVCard(contact, { preserveFrom: stored });
    expect(linesOf(text)).toEqual(expect.arrayContaining([
      `VERSION:${version}`, "FN:New name", "NOTE:first\\nsecond", "X-DETAIL:a\\nb", birthday, "item1.TEL:+49 30 1", "item1.X-ABLabel:Büro",
    ]));
    expect(parseVCards(text)[0]!.notes!["n1"]!.note).toBe("first\nsecond");
  });

  it("lets no text start a line of its own, whatever its line breaks", () => {
    for (const br of ["\n", "\r\n", "\r"]) {
      const x = `a${br}TEL:666`;
      const year = `2000${br}TEL:666` as unknown as number;
      const text = serializeVCard({
        uid: x, kind: x, name: { full: x }, nicknames: { a: { name: x } }, emails: { a: { address: x } }, phones: { a: { number: x } }, notes: { a: { note: x } },
        anniversaries: { a: { kind: "wedding", date: x }, b: { kind: "other", date: { "@type": "PartialDate", year, month: 1, day: 2 } } },
      });
      expect(text.split(/\r\n|\r|\n/)).not.toContain("TEL:666");
      expect(text.replace(/\r\n/g, "")).not.toMatch(/[\r\n]/);
      expect(parseVCards(text)[0]!.notes!["n1"]!.note).toBe("a\nTEL:666");
    }
  });

  it("reads the labels of phone numbers and email addresses", () => {
    const c = parseVCards(card("3.0", ...iphone, "item7.TEL:1", "item7.X-ABLabel:_$!<Home>!$_"))[0]!;
    expect(Object.values(c.phones!).map((p) => p.label)).toEqual(["Büro", undefined, "Home"]);
    expect(c.emails!["e1"]).toEqual({ address: "x@example.test", label: "Verein" });
  });

  it("writes a label the client gives, changes or takes away", () => {
    const written = parseVCards(serializeVCard({ uid: "u", name: { full: "A" }, phones: { a: { number: "1", label: "Atelier, nord" }, b: { number: "2" } }, emails: { e: { address: "a@b.test", label: "Bureau" } } }))[0]!;
    expect(Object.values(written.phones!)).toEqual([{ number: "1", label: "Atelier, nord" }, { number: "2" }]);
    expect(written.emails!["e1"]!.label).toBe("Bureau");

    const lines = ["item1.TEL;X-OWN=1:1", "item1.X-ABLabel:Front", "TEL;X-OWN=2:2", "item2.X-ABDATE:2010-01-01", "item2.X-ABLabel:_$!<Anniversary>!$_"];
    const stored = card("4.0", ...lines);
    expect(edited(stored, (c) => { c.phones!["p1"]!.label = "Side"; })).toEqual(["item1.X-ABLabel:Side", ...lines.filter((l) => l !== "item1.X-ABLabel:Front")].sort());
    expect(edited(stored, (c) => { delete c.phones!["p1"]!.label; })).toEqual(lines.filter((l) => l !== "item1.X-ABLabel:Front").sort());
    expect(edited(stored, (c) => { c.phones!["p2"]!.label = "Back"; }))
      .toEqual([...lines.filter((l) => l !== "TEL;X-OWN=2:2"), "item3.TEL;X-OWN=2:2", "item3.X-ABLabel:Back"].sort());
  });

  it("gives thousands of labelled numbers a group each without a pause", () => {
    const stored = card("4.0", ...Array.from({ length: 20_000 }, (_, i) => `item${i + 1}.NICKNAME:n${i}`));
    const phones = Object.fromEntries(Array.from({ length: 20_000 }, (_, i) => [`a${i}`, { number: `${i}`, label: `L${i}` }]));
    const started = Date.now();
    const text = serializeVCard({ ...parseVCards(stored)[0]!, phones }, { preserveFrom: stored });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(Object.values(parseVCards(text)[0]!.phones!)).toEqual(Object.values(phones));
  });

  it("tells two entries that say the same apart by their labels", () => {
    const lines = ["item1.TEL:+49 30 1", "item1.X-ABLabel:Front", "item2.TEL:+49 30 1", "item2.X-ABLabel:Back"];
    expect(edited(card("3.0", ...lines), (c) => { delete c.phones!["p1"]; })).toEqual(lines.slice(2));
  });

  it("keeps the label of a number with the number's id, whatever another one says", () => {
    const front = "item1.X-ABLabel:Front", back = "item2.X-ABLabel:Back";
    const stored = card("3.0", "item1.TEL;X-OWN=1:111", front, "item2.TEL;X-OWN=2:222", back);
    const numbers = (p1: string, p2: string) => edited(stored, (c) => { c.phones!["p1"]!.number = p1; c.phones!["p2"]!.number = p2; });
    expect(numbers("222", "222")).toEqual(["item1.TEL:222", front, "item2.TEL;X-OWN=2:222", back].sort());
    expect(numbers("222", "333")).toEqual(["item1.TEL:222", front, "item2.TEL:333", back].sort());
    expect(numbers("222", "111")).toEqual(["item1.TEL:222", front, "item2.TEL:111", back].sort());
    // An id the card didn't have finds the line of a removed number.
    expect(edited(stored, (c) => { c.phones = { new: { number: "222", label: "Back" }, p1: { number: "222", label: "Front" } }; }))
      .toEqual(["item1.TEL:222", front, "item2.TEL;X-OWN=2:222", back].sort());
  });

  it("keeps a changed line of any kind in its group", () => {
    const lines = (n: string) => [
      `NICKNAME:a${n}`, `NICKNAME:b${n}`, `EMAIL:a${n}`, `EMAIL:b${n}`, `TEL:1${n}`, `TEL:2${n}`, `ORG:a${n}`, `ORG:b${n}`, `TITLE:a${n}`, `ROLE:b${n}`, `TITLE:c${n}`,
      `ADR:;;a${n};;;;`, `ADR:;;b${n};;;;`, `NOTE:a${n}`, `NOTE:b${n}`, `URL:a${n}`, `URL:b${n}`, `BDAY:2001010${n}`, `ANNIVERSARY:2002010${n}`, `ANNIVERSARY:2003010${n}`, `DEATHDATE:2004010${n}`,
    ].map((l, i) => `item${i}.${l}`);
    const changed = parseVCards(card("4.0", ...lines("2")))[0]!;
    expect(edited(card("4.0", ...lines("1")), (c) => { Object.assign(c, changed); })).toEqual(lines("2").sort());
  });

  it("keeps the label of a chat address with its id too", () => {
    const lines = (a: string, b: string) => [`item1.IMPP:xmpp:${a}@example.test`, "item1.X-ABLabel:Front", `item2.IMPP:xmpp:${b}@example.test`, "item2.X-ABLabel:Back"];
    expect(edited(card("3.0", ...lines("a", "a")), (c) => { delete c.onlineServices!["os1"]; })).toEqual(lines("a", "a").slice(2));
    expect(edited(card("3.0", ...lines("a", "b")), (c) => { c.onlineServices!["os1"]!.uri = "xmpp:b@example.test"; })).toEqual(lines("b", "b").sort());
  });

  it("writes a replaced photo in the form of the card's version", () => {
    const uri = `data:image/png;base64,${PIXEL}`;
    const replaced = (stored: string) => {
      const c = parseVCards(stored)[0]!;
      c.media = { m1: { ...c.media!["m1"]!, uri, mediaType: "image/png" } };
      const text = serializeVCard(c, { preserveFrom: stored });
      expect(parseVCards(text)[0]!.media).toEqual(c.media);
      return linesOf(text).filter((l) => l.includes("PHOTO"));
    };
    expect(replaced(card("3.0", "PHOTO;ENCODING=b;TYPE=JPEG:QUJD"))).toEqual([`PHOTO;ENCODING=b;TYPE=PNG:${PIXEL}`]);
    expect(replaced(card("4.0", "PHOTO:data:image/jpeg;base64,QUJD"))).toEqual([`PHOTO:${uri}`]);
  });

  it("writes new entries of a 3.0 card the way vCard 3.0 has them, and reads them back the same", () => {
    const stored = card("3.0");
    const added = {
      kind: "group" as const,
      members: { "urn:uuid:a": true },
      emails: { e1: { address: "x@example.test", contexts: { work: true }, pref: 1 }, e2: { address: "y@example.test", pref: 2 } },
      media: {
        m1: { kind: "photo", uri: "https://example.test/a.png", mediaType: "image/png" },
        m2: { kind: "photo", uri: "data:image/svg+xml,%3Csvg/%3E", mediaType: "image/svg+xml" },
        m3: { kind: "logo", uri: "data:image/svg+xml;base64,QUJD", mediaType: "image/svg+xml", contexts: { work: true }, pref: 1 },
        m4: { kind: "sound", uri: "data:audio/ogg;base64,QUJD", mediaType: "audio/ogg" },
      },
      onlineServices: { os1: { uri: "https://social.test/@x", service: "Mastodon" } },
      cryptoKeys: {
        k1: { uri: "data:application/pgp-keys;base64,QUJD", mediaType: "application/pgp-keys" },
        k2: { uri: "data:application/pkcs7-mime;base64,QUJD", mediaType: "application/pkcs7-mime" },
        k3: { uri: "mQENBF+a/b=" },
      },
    };
    const text = serializeVCard({ ...parseVCards(stored)[0]!, ...added }, { preserveFrom: stored });
    const out = linesOf(text);
    for (const line of [
      "X-ADDRESSBOOKSERVER-KIND:group", "X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:a",
      "EMAIL;TYPE=work,pref:x@example.test", "EMAIL;PREF=2:y@example.test",
      "PHOTO;VALUE=uri;MEDIATYPE=image/png:https://example.test/a.png",
      "PHOTO;VALUE=uri:data:image/svg+xml,%3Csvg/%3E",
      "LOGO;ENCODING=b;TYPE=SVG+XML,work,pref:QUJD",
      "SOUND;ENCODING=b;TYPE=OGG:QUJD", "X-SOCIALPROFILE;SERVICE-TYPE=Mastodon:https://social.test/@x",
      "KEY;ENCODING=b;TYPE=PGP:QUJD", "KEY;ENCODING=b;TYPE=application/pkcs7-mime:QUJD", "KEY;VALUE=text:mQENBF+a/b=",
    ]) expect(out).toContain(line);
    expect(parseVCards(text)[0]).toMatchObject(added);
  });

  it.each([
    ["PGP", "application/pgp-keys"],
    ["PGP-KEYS", "application/pgp-keys"],
    ["X509", "application/x-x509-ca-cert"],
    ["X-X509-CA-CERT", "application/x-x509-ca-cert"],
  ])("reads a key of TYPE=%s as %s and keeps its type", (type, mediaType) => {
    const line = `item1.KEY;ENCODING=B;TYPE=${type};X-OWN=1:QUJD`;
    const [c] = parseVCards(card("3.0", line));
    expect(c!.cryptoKeys).toEqual({ k1: { uri: `data:${mediaType};base64,QUJD`, mediaType } });
    expect(linesOf(serializeVCard(c!, { preserveFrom: card("3.0", line) }))).toContain(line);
    expect(linesOf(serializeVCard(c!, { preserveFrom: card("2.1", line) }))).toContain(`item1.KEY;X-OWN=1:data:${mediaType};base64,QUJD`);
    // One that is changed has the name RFC 2426 gives the type.
    c!.cryptoKeys = { k1: { ...c!.cryptoKeys!["k1"]!, contexts: { work: true } } };
    const changed = serializeVCard(c!, { preserveFrom: card("3.0", line) });
    expect(changed).toMatch(/KEY;ENCODING=b;TYPE=(PGP|X509),work:QUJD\r\n/);
    expect(parseVCards(changed)[0]!.cryptoKeys).toEqual(c!.cryptoKeys);
  });

  it("writes a file inside a vCard 2.1 as a data: URI", () => {
    const stored = [
      "BEGIN:VCARD",
      "VERSION:2.1",
      "UID:p",
      "FN:P",
      "item1.PHOTO;X-CROP=1;TYPE=PNG;ENCODING=b:iVBO",
      " Rw0K",
      "LOGO;VALUE=uri:https://example.test/logo.png",
      "END:VCARD",
    ].join("\r\n");
    const text = serializeVCard(parseVCards(stored)[0]!, { preserveFrom: stored });
    expect(text).toContain("item1.PHOTO;X-CROP=1:data:image/png;base64,iVBORw0K\r\n");
    expect(text).toContain("LOGO;VALUE=uri:https://example.test/logo.png\r\n");
  });

  it("stores photos, tags, languages, relations, links and personal details", () => {
    const extras = {
      keywords: { Family: true, "a, b": true },
      media: {
        m1: { kind: "photo", uri: "data:image/png;base64,iVBORw0K", mediaType: "image/png", pref: 1 },
        m2: { kind: "logo", uri: "https://example.test/a,b.png", mediaType: "image/png" },
      },
      cryptoKeys: { k1: { uri: "https://example.test/key.asc", mediaType: "application/pgp-keys" } },
      calendars: { c1: { kind: "calendar", uri: "https://example.test/cal" }, c2: { kind: "freeBusy", uri: "https://example.test/fb" } },
      schedulingAddresses: { s1: { uri: "mailto:x@example.test" } },
      directories: { d1: { kind: "entry", uri: "https://example.test/x.vcf" } },
      onlineServices: {
        os1: { uri: "https://social.test/@x", service: "Mastodon", contexts: { private: true } },
        os2: { uri: "xmpp:x@example.test", service: "Jabber", label: "Work; chat" },
      },
      preferredLanguages: { l1: { language: "de", contexts: { work: true }, pref: 2 } },
      personalInfo: { i1: { kind: "hobby", value: "Chess, Go", level: "high" }, i2: { kind: "expertise", value: "Go", level: "low" } },
      relatedTo: { "urn:uuid:a": { relation: { spouse: true } }, "Doe, Jane": { relation: { friend: true, colleague: true } } },
      speakToAs: { grammaticalGender: "feminine", pronouns: { p1: { pronouns: "she/her" } } },
    };
    const card = { uid: "x", name: { full: "X" }, ...extras };
    expect(unstoredProps(card)).toEqual([]);
    expect(parseVCards(serializeVCard(card))[0]).toMatchObject(extras);
  });

  it("stores a key written out as text and leaves out entries that say nothing", () => {
    const card = {
      uid: "x",
      name: { full: "X" },
      cryptoKeys: { k0: { uri: "mQENBF+a/b=" }, k1: { uri: "" } },
      onlineServices: { u0: { uri: "" }, u1: { uri: "", user: "ada" } },
      preferredLanguages: { l0: { language: "" } },
    };
    expect(unstoredProps(card)).toEqual([]);
    const text = serializeVCard(card);
    expect(text).toContain("KEY;VALUE=text:mQENBF+a/b=\r\n");
    expect(text).toContain("IMPP;USERNAME=ada:ada\r\n");
    expect(text).not.toContain("LANG");
    expect(parseVCards(text)[0]!.cryptoKeys).toEqual({ k1: { uri: "mQENBF+a/b=" } });
  });

  it("keeps the line of an entry that didn't change and drops the one of an entry that did", () => {
    const stored = [
      "BEGIN:VCARD",
      "VERSION:4.0",
      "UID:u",
      "FN:U",
      "CATEGORIES:one,two",
      "item1.IMPP;X-SERVICE-TYPE=Jabber;X-OWN=1:xmpp:a@example.test",
      "IMPP;X-OWN=2:xmpp:b@example.test",
      "CATEGORIES:",
      "END:VCARD",
    ].join("\r\n");
    const [c] = parseVCards(stored);
    // The client may use ids of its own.
    c!.onlineServices = { a: c!.onlineServices!["os1"]!, b: { uri: "xmpp:c@example.test" } };
    const same = serializeVCard(c!, { preserveFrom: stored }).split("\r\n");
    expect(same).toContain("item1.IMPP;X-SERVICE-TYPE=Jabber;X-OWN=1:xmpp:a@example.test");
    expect(same).toContain("IMPP:xmpp:c@example.test");
    expect(same.filter((l) => l.includes("IMPP"))).toHaveLength(2);
    expect(same.filter((l) => l.startsWith("CATEGORIES"))).toEqual(["CATEGORIES:one,two", "CATEGORIES:"]);

    c!.keywords = { two: true, three: true };
    const changed = serializeVCard(c!, { preserveFrom: stored }).split("\r\n");
    expect(changed.filter((l) => l.startsWith("CATEGORIES"))).toEqual(["CATEGORIES:", "CATEGORIES:two,three"]);
  });

  it("derives FN from components, org, or email when no full name is given", () => {
    expect(serializeVCard({ uid: "1", name: { components: [{ kind: "given", value: "Ada" }, { kind: "surname", value: "Lovelace" }] } }))
      .toContain("FN:Ada Lovelace");
    expect(serializeVCard({ uid: "2", organizations: { o: { name: "ACME" } } })).toContain("FN:ACME");
    expect(serializeVCard({ uid: "3", emails: { e: { address: "x@y.z" } } })).toContain("FN:x@y.z");
  });

  it("serialises groups with KIND and MEMBER, and partial anniversary dates", () => {
    const text = serializeVCard({
      uid: "g",
      kind: "group",
      name: { full: "Team" },
      members: { "urn:uuid:a": true, "urn:uuid:b": false },
      anniversaries: {
        w: { kind: "wedding", date: { "@type": "PartialDate", month: 6, day: 21 } },
        d: { kind: "death", date: { "@type": "Timestamp", utc: "2020-01-02T03:04:05Z" } },
      },
    });
    expect(text).toContain("KIND:group");
    expect(text).toContain("MEMBER:urn:uuid:a");
    expect(text).not.toContain("urn:uuid:b");
    expect(text).toContain("ANNIVERSARY:--0621");
    expect(text).toContain("DEATHDATE:20200102T030405Z");
  });

  it("folds long lines at 75 octets without splitting multi-byte characters", () => {
    const long = "NOTE:" + "ü".repeat(60);
    const folded = fold(long);
    const lines = folded.split("\r\n");
    expect(lines.length).toBeGreaterThan(1);
    for (const l of lines) expect(Buffer.byteLength(l, "utf8")).toBeLessThanOrEqual(75);
    expect(lines.slice(1).every((l) => l.startsWith(" "))).toBe(true);
    // Unfolding restores the original.
    expect(folded.replace(/\r\n /g, "")).toBe(long);
  });

  it("escapes backslash, comma, semicolon and newline", () => {
    expect(escapeValue("a\\b,c;d\ne")).toBe("a\\\\b\\,c\\;d\\ne");
  });

  it("lists only the properties the projection does not manage", () => {
    const text = [
      "BEGIN:VCARD",
      "VERSION:4.0",
      "UID:1",
      "FN:X",
      "PHOTO;ENCODING=b:abc",
      " def",
      "X-FOO:bar",
      "EMAIL:x@y",
      "END:VCARD",
    ].join("\r\n");
    expect(unmanagedLines(text)).toEqual(["PHOTO;ENCODING=b:abcdef", "X-FOO:bar"]);
  });
});

describe("long lines", () => {
  const card = (line: string) => ["BEGIN:VCARD", "VERSION:3.0", "FN:X", line, "END:VCARD"].join("\r\n");

  it("reads a line with 50,000 parameters without a pause", () => {
    for (const param of [";HOME", ";TYPE=home"]) {
      const text = card(`TEL${param.repeat(50_000)}:+49 30 1`);
      const start = performance.now();
      const phones = parseVCards(text)[0]!.phones;
      expect(performance.now() - start).toBeLessThan(1000);
      expect(phones).toEqual({ p1: { number: "+49 30 1", contexts: { private: true } } });
    }
  });

  it("keeps a photo of several MB and every value of a long parameter", () => {
    const photo = "A".repeat(5_000_000);
    expect(unmanagedLines(card(`PHOTO;ENCODING=b;TYPE=JPEG:${photo}`))).toEqual([`PHOTO;ENCODING=b;TYPE=JPEG:${photo}`]);
    const members = Array.from({ length: 5000 }, (_, i) => `"mailto:person${i}@example.org"`);
    expect(parseLine(`ATTENDEE;MEMBER=${members.join(",")}:mailto:a@example.org`, true)!.params["MEMBER"]).toHaveLength(5000);
  });

  it("reads and writes a contact with thousands of categories, languages and relations without a pause", () => {
    const lines = Array.from({ length: 8000 }, (_, i) => [`CATEGORIES:c${i}`, `LANG;PREF=${1 + (i % 100)}:l${i}`, `RELATED;TYPE=t${i}:urn:uuid:one`]).flat();
    const text = card(lines.join("\r\n"));
    const start = performance.now();
    const c = parseVCards(text)[0]!;
    const out = serializeVCard({ ...c, preferredLanguages: { ...c.preferredLanguages, l2: { language: "changed" } } }, { preserveFrom: text });
    expect(performance.now() - start).toBeLessThan(2000);
    expect(Object.keys((c.relatedTo!["urn:uuid:one"] as { relation: object }).relation)).toHaveLength(8000);
    expect(out).toContain("\r\nCATEGORIES:c7999\r\n");
    expect(out).toContain("\r\nLANG;PREF=1:l0\r\n");
    expect(out).not.toMatch(/:l1\r\n/);
    expect(out).toContain("\r\nLANG:changed\r\n");
  });
});

it("keeps translated FN and N variants when editing a note or the displayed name", () => {
  const text = [
    "BEGIN:VCARD",
    "VERSION:4.0",
    "UID:1",
    "FN;ALTID=1;LANGUAGE=ja:Yamada Taro",
    "FN;ALTID=1;LANGUAGE=en:Taro Yamada",
    "N;ALTID=1;LANGUAGE=en:Yamada;Taro;;;",
    "N;ALTID=1;LANGUAGE=ja:;;;;;ignored-6th",
    "NOTE:old",
    "END:VCARD",
  ].join("\r\n");
  const card = parseVCards(text)[0]!;
  expect(card.name?.full).toBe("Taro Yamada");
  expect(card.name?.components).toEqual([{ kind: "surname", value: "Yamada" }, { kind: "given", value: "Taro" }]);

  const noteEdit = serializeVCard({ ...card, notes: { n1: { note: "new" } } }, { preserveFrom: text });
  expect(noteEdit).toContain("FN;ALTID=1;LANGUAGE=ja:Yamada Taro\r\nFN;ALTID=1;LANGUAGE=en:Taro Yamada\r\n");
  expect(noteEdit).toContain("N;ALTID=1;LANGUAGE=en:Yamada;Taro;;;\r\nN;ALTID=1;LANGUAGE=ja:;;;;;ignored-6th\r\n");

  const nameEdit = serializeVCard(
    { ...card, name: { full: "Taro Sato", components: [{ kind: "surname", value: "Sato" }, { kind: "given", value: "Taro" }] } },
    { preserveFrom: text },
  );
  expect(nameEdit).toContain("FN;ALTID=1;LANGUAGE=ja:Yamada Taro\r\nFN;ALTID=1;LANGUAGE=en:Taro Sato\r\n");
  expect(nameEdit).toContain("N;ALTID=1;LANGUAGE=en:Sato;Taro;;;\r\nN;ALTID=1;LANGUAGE=ja:;;;;;ignored-6th\r\n");
});

it("treats Apple X-ABShowAs:COMPANY as kind=org and drops it when changed to another kind", () => {
  const company = "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:1\r\nFN:Acme\r\nORG:Acme\r\nX-ABShowAs:COMPANY\r\nEND:VCARD";
  const card = parseVCards(company)[0]!;
  expect(card.kind).toBe("org");

  // Explicit KIND wins over X-ABShowAs:COMPANY.
  const explicit = company.replace("END:VCARD", "KIND:group\r\nEND:VCARD");
  expect(parseVCards(explicit)[0]!.kind).toBe("group");

  const asPerson = serializeVCard({ ...card, kind: "individual" }, { preserveFrom: company });
  expect(asPerson).not.toMatch(/X-ABShowAs/i);
  expect(parseVCards(asPerson)[0]!.kind).toBe("individual");
});

it("keeps an ORG department in units when the company name is empty", () => {
  const text = "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:1\r\nFN:Ada\r\nORG:;Research;AI\r\nEND:VCARD";
  const card = parseVCards(text)[0]!;
  expect(card.organizations).toEqual({ o1: { units: [{ name: "Research" }, { name: "AI" }] } });
  expect(serializeVCard({ ...card, notes: { n1: { note: "x" } } }, { preserveFrom: text })).toContain("ORG:;Research;AI\r\n");
});

it("encodes inline photos with data URI parameters or base64 whitespace as ENCODING=b in vCard 3.0", () => {
  const stored = "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:1\r\nFN:Ada\r\nEND:VCARD";
  const out = serializeVCard(
    {
      uid: "1",
      name: { full: "Ada" },
      media: {
        m1: { kind: "photo", uri: "data:image/png;name=face.png;base64,QUJD REVG\r\n" },
      },
    },
    { preserveFrom: stored },
  );
  expect(out).toContain("PHOTO;ENCODING=b;TYPE=PNG:QUJDREVG");
  expect(out).not.toContain("VALUE=uri");
  expect(parseVCards(out)[0]!.media).toEqual({
    m1: { kind: "photo", uri: "data:image/png;base64,QUJDREVG", mediaType: "image/png" },
  });
});
