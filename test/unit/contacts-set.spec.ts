// End-to-end tests for the CardDAV write path (ContactCard/set and
// AddressBook/set) against an in-memory fake DAV server bolted onto
// globalThis.fetch. The fake speaks just enough PROPFIND / REPORT / PUT /
// DELETE / MKCOL / PROPPATCH to exercise the real client + handlers.

import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  addressBookChanges,
  addressBookGet,
  addressBookSet,
  contactCardChanges,
  contactCardGet,
  contactCardQueryChanges,
  contactCardSet,
  contactCardQuery,
  applyPatch,
  type ContactCtx,
} from "../../src/jmap/methods/contacts.js";
import { Store, type AccountRow } from "../../src/state/store.js";
import type { ProviderConfig } from "../../src/util/config.js";
import { CardDavClient, cachedBody, rememberVCard, resetCardDavCaches, vcardCacheLimits } from "../../src/carddav/client.js";

// -- fake CardDAV server ------------------------------------------------------

interface Resource {
  data: string;
  etag: string;
}
interface Book {
  displayName: string;
  description: string | null;
  resources: Map<string, Resource>;
  /** Reported as current-user-privilege-set when set. */
  privileges?: string[];
  /** The ctag it names however it changes. */
  frozen?: string;
  /** Answers displayname, getctag and sync-token as a server that has none: empty, in a 404 propstat. */
  bare?: boolean;
}

const HOME = "/books/u/";
const PRINCIPAL = "/principals/u/";

class FakeDav {
  books = new Map<string, Book>();
  /** Reported on the home as the default book when set. */
  defaultBook?: string;
  /** The status it answers a new book with, when it makes none. */
  noBooks = 0;
  logins = new Set(["u:p"]);
  /** Paths in the home that something other than an address book has. */
  taken = new Set<string>();
  calls: Array<{ method: string; path: string; headers: Record<string, string>; body: string }> = [];
  private etagSeq = 0;

  addBook(slug: string, displayName: string, cards: Array<[string, string]> = []): string {
    const href = `${HOME}${slug}/`;
    const book: Book = { displayName, description: null, resources: new Map() };
    for (const [file, data] of cards) book.resources.set(href + file, { data, etag: this.nextEtag() });
    this.books.set(href, book);
    return href;
  }

  nextEtag(): string {
    return `"e${++this.etagSeq}"`;
  }

  handle(method: string, url: string, headers: Record<string, string>, body: string): Response {
    const path = decodeURIComponent(new URL(url).pathname);
    this.calls.push({ method, path, headers, body });
    if (!this.logins.has(Buffer.from(headers["authorization"]?.slice("Basic ".length) ?? "", "base64").toString())) {
      return new Response("nope", { status: 401 });
    }
    // Strict servers (Radicale) reject XML with a namespace-prefixed name
    // inside the local name — the client once emitted `<D:DAV:resourcetype/>`.
    if (/<[A-Za-z]+:[A-Za-z]+:/.test(body)) return new Response("malformed XML", { status: 400 });
    switch (method) {
      case "PROPFIND":
        return this.propfind(path, headers["depth"] ?? "0", body);
      case "REPORT":
        return this.report(path, body);
      case "PUT":
        return this.put(path, headers, body);
      case "DELETE":
        return this.delete(path, headers);
      case "MKCOL":
        return this.mkcol(path, body);
      case "PROPPATCH":
        return this.proppatch(path, body);
    }
    return new Response("method", { status: 405 });
  }

  private ms(responses: string): Response {
    const xml = `<?xml version="1.0"?><D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav" xmlns:CS="http://calendarserver.org/ns/">${responses}</D:multistatus>`;
    return new Response(xml, { status: 207, headers: { "content-type": "application/xml" } });
  }

  private bookResponse(href: string, b: Book): string {
    if (b.bare) {
      return `<D:response><D:href>${href}</D:href><D:propstat><D:prop>
        <D:resourcetype><D:collection/><C:addressbook/></D:resourcetype>
      </D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat><D:propstat><D:prop>
        <D:displayname/><CS:getctag/><D:sync-token/>
      </D:prop><D:status>HTTP/1.1 404 Not Found</D:status></D:propstat></D:response>`;
    }
    const ctag = b.frozen ?? Array.from(b.resources.values()).map((r) => r.etag).join("");
    return `<D:response><D:href>${href}</D:href><D:propstat><D:prop>
      <D:resourcetype><D:collection/><C:addressbook/></D:resourcetype>
      <D:displayname>${esc(b.displayName)}</D:displayname>
      ${b.description ? `<C:addressbook-description>${esc(b.description)}</C:addressbook-description>` : ""}
      ${b.privileges ? `<D:current-user-privilege-set>${b.privileges.map((p) => `<D:privilege><D:${p}/></D:privilege>`).join("")}</D:current-user-privilege-set>` : ""}
      <CS:getctag>"${esc(ctag)}"</CS:getctag>
    </D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
  }

  private propfind(path: string, depth: string, body: string): Response {
    if (path === "/") {
      return this.ms(`<D:response><D:href>/</D:href><D:propstat><D:prop>
        <D:resourcetype><D:collection/></D:resourcetype>
        <D:current-user-principal><D:href>${PRINCIPAL}</D:href></D:current-user-principal>
      </D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`);
    }
    if (path === PRINCIPAL) {
      return this.ms(`<D:response><D:href>${PRINCIPAL}</D:href><D:propstat><D:prop>
        <C:addressbook-home-set><D:href>${HOME}</D:href></C:addressbook-home-set>
      </D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`);
    }
    if (path === HOME) {
      const self = `<D:response><D:href>${HOME}</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype>${this.defaultBook ? `<C:default-addressbook-URL><D:href>${this.defaultBook}</D:href></C:default-addressbook-URL>` : ""}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
      if (depth === "0") return this.ms(self);
      return this.ms(self + Array.from(this.books.entries()).map(([h, b]) => this.bookResponse(h, b)).join(""));
    }
    const book = this.books.get(path);
    if (book) {
      let out = this.bookResponse(path, book);
      if (depth === "1") {
        for (const [h, r] of book.resources) {
          out += `<D:response><D:href>${h}</D:href><D:propstat><D:prop><D:resourcetype/><D:getetag>${esc(r.etag)}</D:getetag></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
        }
      }
      return this.ms(out);
    }
    void body;
    return new Response("not found", { status: 404 });
  }

  private report(path: string, body: string): Response {
    const book = this.books.get(path);
    if (!book) return new Response("not found", { status: 404 });
    const hrefs = Array.from(body.matchAll(/<D:href>([^<]+)<\/D:href>/g)).map((m) => m[1]!);
    let out = "";
    for (const h of hrefs) {
      const r = book.resources.get(h);
      if (!r) {
        out += `<D:response><D:href>${h}</D:href><D:status>HTTP/1.1 404 Not Found</D:status></D:response>`;
        continue;
      }
      out += `<D:response><D:href>${h}</D:href><D:propstat><D:prop><D:getetag>${esc(r.etag)}</D:getetag><C:address-data>${esc(r.data)}</C:address-data></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
    }
    return this.ms(out);
  }

  private bookFor(resourcePath: string): [string, Book] | null {
    for (const [h, b] of this.books) if (resourcePath.startsWith(h)) return [h, b];
    return null;
  }

  private put(path: string, headers: Record<string, string>, body: string): Response {
    const hit = this.bookFor(path);
    if (!hit) return new Response("no such collection", { status: 409 });
    const [, book] = hit;
    const existing = book.resources.get(path);
    if (headers["if-none-match"] === "*" && existing) return new Response("exists", { status: 412 });
    if (headers["if-match"] && (!existing || existing.etag !== headers["if-match"])) {
      return new Response("etag mismatch", { status: 412 });
    }
    if (!/^text\/vcard/.test(headers["content-type"] ?? "")) return new Response("type", { status: 415 });
    if (!/BEGIN:VCARD/.test(body) || !/\r\nUID:/.test(body)) return new Response("bad vcard", { status: 400 });
    const etag = this.nextEtag();
    book.resources.set(path, { data: body, etag });
    return new Response(null, { status: existing ? 204 : 201, headers: { etag } });
  }

  private delete(path: string, headers: Record<string, string>): Response {
    if (this.books.has(path)) {
      this.books.delete(path);
      return new Response(null, { status: 204 });
    }
    const hit = this.bookFor(path);
    if (!hit) return new Response("not found", { status: 404 });
    const [, book] = hit;
    const existing = book.resources.get(path);
    if (!existing) return new Response("not found", { status: 404 });
    if (headers["if-match"] && existing.etag !== headers["if-match"]) return new Response("etag", { status: 412 });
    book.resources.delete(path);
    return new Response(null, { status: 204 });
  }

  private mkcol(path: string, body: string): Response {
    if (this.noBooks) return new Response("no", { status: this.noBooks });
    if (this.books.has(path) || this.taken.has(path)) return new Response("exists", { status: 405 });
    if (!path.startsWith(HOME)) return new Response("conflict", { status: 409 });
    if (!/<C:addressbook\/>/.test(body)) return new Response("not an addressbook", { status: 403 });
    const name = /<D:displayname>([^<]*)<\/D:displayname>/.exec(body)?.[1] ?? "";
    const desc = /<C:addressbook-description>([^<]*)<\/C:addressbook-description>/.exec(body)?.[1] ?? null;
    this.books.set(path, { displayName: unesc(name), description: desc ? unesc(desc) : null, resources: new Map() });
    return new Response(null, { status: 201 });
  }

  private proppatch(path: string, body: string): Response {
    const book = this.books.get(path);
    if (!book) return new Response("not found", { status: 404 });
    const name = /<D:displayname>([^<]*)<\/D:displayname>/.exec(body)?.[1];
    if (name !== undefined) book.displayName = unesc(name);
    const desc = /<C:addressbook-description>([^<]*)<\/C:addressbook-description>/.exec(body)?.[1];
    if (desc !== undefined) book.description = unesc(desc);
    if (/<D:remove>[\s\S]*addressbook-description/.test(body)) book.description = null;
    return this.ms(`<D:response><D:href>${path}</D:href><D:propstat><D:prop><D:displayname/></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`);
  }
}

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
function unesc(s: string): string {
  return s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
}

// -- fixtures -----------------------------------------------------------------

const provider: ProviderConfig = {
  imap: { host: "imap.test", port: 993 },
  smtp: { host: "smtp.test", port: 465 },
  sieve: null,
  carddav: { host: "dav.test", port: 443, secure: true, basePath: "/" },
  auth: { mech: ["PLAIN"] },
};

const ctx: ContactCtx = {
  account: { id: 7, username: "u" } as AccountRow,
  provider,
  creds: { mech: "PLAIN", username: "u", password: "p" },
};

const ALICE = [
  "BEGIN:VCARD",
  "VERSION:4.0",
  "UID:alice-uid",
  "FN:Alice Example",
  "N:Example;Alice;;;",
  "EMAIL;TYPE=work:alice@example.test",
  "PHOTO;ENCODING=b;TYPE=JPEG:/9j/4AAQSkZJRg==",
  "X-CUSTOM-THING:keep me",
  "END:VCARD",
  "",
].join("\r\n");

let dav: FakeDav;

beforeEach(() => {
  // Each case gets a fresh server behind the same origin+user, so the client's
  // cross-instance discovery/book caches must be cleared with it.
  resetCardDavCaches();
  dav = new FakeDav();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries((init?.headers ?? {}) as Record<string, string>)) headers[k.toLowerCase()] = v;
      return dav.handle(init?.method ?? "GET", url, headers, typeof init?.body === "string" ? init.body : "");
    }),
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("CardDAV request caching", () => {
  it("discovers the principal and home set once across calls", async () => {
    dav.addBook("default", "Default", [["alice.vcf", ALICE]]);

    await addressBookGet({ accountId: "7", ids: null }, ctx);
    const discoveryPaths = (p: string) => p === "/" || p === PRINCIPAL;
    const firstPass = dav.calls.filter((c) => c.method === "PROPFIND" && discoveryPaths(c.path)).length;
    expect(firstPass).toBeGreaterThan(0);

    // A second contacts call on the same account must not re-walk discovery.
    await addressBookGet({ accountId: "7", ids: null }, ctx);
    const secondPass = dav.calls.filter((c) => c.method === "PROPFIND" && discoveryPaths(c.path)).length;
    expect(secondPass).toBe(firstPass);
  });

  it("serves unchanged vCards from cache instead of re-issuing REPORTs", async () => {
    dav.addBook("default", "Default", [["alice.vcf", ALICE]]);

    const first = await contactCardGet({ accountId: "7", ids: null }, ctx);
    expect(first.list).toHaveLength(1);
    const reportsAfterFirst = dav.calls.filter((c) => c.method === "REPORT").length;
    expect(reportsAfterFirst).toBeGreaterThan(0);

    // Same etags => the bodies we already hold are still current.
    const second = await contactCardGet({ accountId: "7", ids: null }, ctx);
    expect(second.list).toEqual(first.list);
    expect(dav.calls.filter((c) => c.method === "REPORT").length).toBe(reportsAfterFirst);
  });

  it("re-fetches a vCard once its etag moves", async () => {
    const href = dav.addBook("default", "Default", [["alice.vcf", ALICE]]);
    const { cardIds } = await ids();
    const reportsBefore = dav.calls.filter((c) => c.method === "REPORT").length;

    // Rewrite the card server-side, giving it a new etag, and drop the
    // listing cache the way a write through this proxy would.
    const book = dav.books.get(href)!;
    const res = book.resources.get(href + "alice.vcf")!;
    res.data = res.data.replace("Alice Example", "Alice Renamed");
    res.etag = dav.nextEtag();
    resetCardDavCaches();

    const after = await contactCardGet({ accountId: "7", ids: cardIds }, ctx);
    expect(dav.calls.filter((c) => c.method === "REPORT").length).toBeGreaterThan(reportsBefore);
    expect(JSON.stringify(after.list)).toContain("Alice Renamed");
  });

  it("re-lists address books after a write invalidates the cache", async () => {
    dav.addBook("default", "Default", [["alice.vcf", ALICE]]);
    const { bookId, cardIds } = await ids();
    const listsBefore = dav.calls.filter((c) => c.method === "PROPFIND" && c.path === HOME).length;

    // A read served from cache adds no PROPFIND on the home set...
    await addressBookGet({ accountId: "7", ids: null }, ctx);
    expect(dav.calls.filter((c) => c.method === "PROPFIND" && c.path === HOME).length).toBe(listsBefore);

    // ...but a destroy must, so the returned state reflects the new ctag.
    await contactCardSet({ accountId: "7", destroy: [cardIds[0]!] }, ctx);
    expect(dav.calls.filter((c) => c.method === "PROPFIND" && c.path === HOME).length).toBeGreaterThan(listsBefore);
    expect(bookId).toBeTruthy();
  });

  /** What the server was asked for, by method and path. */
  const asked = (method: string, path: string) => dav.calls.filter((c) => c.method === method && c.path === path).length;
  const load = () => contactCardGet({ accountId: "7", ids: null }, ctx);
  const card = (n: number) => ALICE.replace("alice-uid", `uid-${n}`).replace("FN:Alice", `FN:Alice ${n}`);
  const names = async () => (await load()).list.map((c) => c.name?.full);

  it("lists a book again only when the server names another version of it, however long a client takes", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    const [a, b] = [dav.addBook("a", "A", [["alice.vcf", ALICE]]), dav.addBook("b", "B", [["bob.vcf", card(2)]])];
    await load();
    for (let i = 0; i < 4; i++) {
      vi.advanceTimersByTime(20_000);
      await load();
    }
    expect([asked("PROPFIND", a), asked("PROPFIND", b), asked("REPORT", a), asked("REPORT", b)]).toEqual([1, 1, 1, 1]);
    // Changed by another program.
    dav.books.get(b)!.resources.set(`${b}new.vcf`, { data: card(3), etag: dav.nextEtag() });
    vi.advanceTimersByTime(20_000);
    expect(await names()).toEqual(["Alice Example", "Alice 2 Example", "Alice 3 Example"]);
    expect([asked("PROPFIND", a), asked("PROPFIND", b)]).toEqual([1, 2]);
  });

  it("lists a book without a version again with each list of books", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    const href = dav.addBook("a", "A", [["alice.vcf", ALICE]]);
    dav.books.get(href)!.bare = true;
    await load();
    await load();
    expect([asked("PROPFIND", href), asked("REPORT", href)]).toEqual([1, 1]);
    dav.books.get(href)!.resources.set(`${href}new.vcf`, { data: card(3), etag: dav.nextEtag() });
    vi.advanceTimersByTime(20_000);
    expect(await names()).toEqual(["Alice Example", "Alice 3 Example"]);
  });

  it("doesn't take a listing for newer than it is when the book changes while it is read", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    const href = dav.addBook("a", "A", [["alice.vcf", ALICE]]);
    const { handle } = dav;
    // The new card comes right after the listing, before the cards are read.
    dav.handle = (...args) => {
      const res = handle.apply(dav, args);
      if (args[0] === "PROPFIND" && args[1].endsWith(href)) dav.books.get(href)!.resources.set(`${href}new.vcf`, { data: card(3), etag: '"new"' });
      return res;
    };
    expect(await names()).toEqual(["Alice Example"]);
    vi.advanceTimersByTime(20_000);
    expect(await names()).toEqual(["Alice Example", "Alice 3 Example"]);
  });

  it("asks the server once for what a client asks for twice at the same time", async () => {
    const href = dav.addBook("a", "A", Array.from({ length: 120 }, (_, i) => [`${i}.vcf`, card(i)]));
    const [first, second] = await Promise.all([load(), load()]);
    expect(first.list).toHaveLength(120);
    expect(second.list.map((c) => c.uid).sort()).toEqual(first.list.map((c) => c.uid).sort());
    expect([asked("PROPFIND", HOME), asked("PROPFIND", href), asked("REPORT", href)]).toEqual([1, 1, 3]);
    // Not when a card was saved in between.
    const reading = load();
    await contactCardSet({ accountId: "7", create: { c: { name: { full: "Bob" } } } }, ctx);
    expect(await names()).toContain("Bob");
    await reading;
  });

  /** Holds the answer to the next request like this one, as the server had it when it was asked, until `go` is called. */
  function hold(method: string, path: string): { go: () => void; asked: Promise<void> } {
    let go!: () => void;
    let isAsked!: () => void;
    const released = new Promise<void>((r) => (go = r));
    const asked = new Promise<void>((r) => (isAsked = r));
    const { handle } = dav;
    dav.handle = ((...args: Parameters<FakeDav["handle"]>) => {
      const res = handle.apply(dav, args);
      if (args[0] !== method || !args[1].endsWith(path)) return res;
      dav.handle = handle;
      isAsked();
      return released.then(() => res);
    }) as never;
    return { go, asked };
  }
  const as = (username: string, password: string, host = "dav.test"): ContactCtx =>
    ({ account: { id: 7, username }, provider: { ...provider, carddav: { ...provider.carddav!, host } }, creds: { mech: "PLAIN", username, password } }) as ContactCtx;

  it.each([
    ["password", as("u", "p2")],
    ["user", as("v", "p")],
    ["server", as("u", "p", "dav2.test")],
  ])("shares no answer with another %s", async (_what, other) => {
    dav.logins = new Set(["u:p", "u:p2", "v:p"]);
    const href = dav.addBook("a", "A", [["alice.vcf", ALICE]]);
    await Promise.all([load(), contactCardGet({ accountId: "7", ids: null }, other)]);
    expect([asked("PROPFIND", HOME), asked("PROPFIND", href), asked("REPORT", href)]).toEqual([2, 2, 2]);
    resetCardDavCaches();
    dav.logins = new Set(["u:p"]);
    const [right, wrong] = await Promise.allSettled([load(), contactCardGet({ accountId: "7", ids: null }, as("u", "wrong"))]);
    expect([right.status, wrong.status]).toEqual(["fulfilled", "rejected"]);
  });

  it.each(["PROPFIND", "REPORT"])("gives nobody what was asked for before a card was saved (%s)", async (method) => {
    const href = dav.addBook("a", "A", [["alice.vcf", ALICE]]);
    dav.books.get(href)!.frozen = "1";
    const { cardIds } = await ids();
    resetCardDavCaches();
    const held = hold(method, href);
    const early = load();
    await held.asked;
    await contactCardSet({ accountId: "7", create: { c: { name: { full: "Bob" } } }, update: { [cardIds[0]!]: { "name/full": "Alice Changed" } } }, ctx);
    // Both while the first is still on its way, and once it is there.
    expect((await names()).sort()).toEqual(["Alice Changed", "Bob"]);
    held.go();
    await early;
    expect((await names()).sort()).toEqual(["Alice Changed", "Bob"]);
  });

  it("doesn't keep a list of books or cards that a write overtook", async () => {
    const href = dav.addBook("a", "A", [["alice.vcf", ALICE]]);
    for (const path of [HOME, href]) {
      resetCardDavCaches();
      dav.books.get(href)!.frozen = "1";
      const held = hold("PROPFIND", path);
      const early = load();
      await held.asked;
      const file = `${path.length}.vcf`;
      await new CardDavClient({ host: "dav.test", port: 443, secure: true, basePath: "/", creds: ctx.creds }).putResource(href + file, card(path.length));
      held.go();
      await early;
      const before = asked("PROPFIND", path);
      expect(await names()).toContain(`Alice ${path.length} Example`);
      expect(asked("PROPFIND", path)).toBe(before + 1);
    }
  });

  it("knows a listing by the version from before it, also when the books are listed meanwhile", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    const href = dav.addBook("a", "A", [["alice.vcf", ALICE]]);
    const client = new CardDavClient({ host: "dav.test", port: 443, secure: true, basePath: "/", creds: ctx.creds });
    await client.listAddressBooks();
    const held = hold("PROPFIND", href);
    const early = client.listResources(href);
    await held.asked;
    dav.books.get(href)!.resources.set(`${href}new.vcf`, { data: card(3), etag: dav.nextEtag() });
    vi.advanceTimersByTime(20_000);
    await client.listAddressBooks();
    held.go();
    expect(await early).toHaveLength(1);
    expect(await client.listResources(href)).toHaveLength(2);
  });

  it("lists a book again after two minutes when its version never moves", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    const href = dav.addBook("a", "A", [["alice.vcf", ALICE]]);
    dav.books.get(href)!.frozen = "1";
    await load();
    dav.books.get(href)!.resources.set(`${href}new.vcf`, { data: card(3), etag: dav.nextEtag() });
    vi.advanceTimersByTime(119_000);
    expect(await names()).toHaveLength(1);
    vi.advanceTimersByTime(2_000);
    expect(await names()).toHaveLength(2);
  });

  it("gives another state than before #157, when cards came in another form", async () => {
    const href = dav.addBook("a", "A", [["alice.vcf", ALICE]]);
    const ctag = `"${dav.books.get(href)!.resources.get(`${href}alice.vcf`)!.etag}"`;
    const before = createHash("sha1").update(`${href}\0${ctag}\0`).digest("base64url").slice(0, 16);
    const { state } = await load();
    expect(state).not.toBe(before);
    expect(state).toBe(createHash("sha1").update(`2\0${href}\0${ctag}\0`).digest("base64url").slice(0, 16));
  });

  it("keeps cards by their size, not their number, the ones read last", () => {
    const { maxChars } = vcardCacheLimits;
    const kept = (n: number) => cachedBody(`k${n}`);
    for (let n = 0; n < 6000; n++) rememberVCard(`k${n}`, "Zoë Žižek");
    expect([kept(0), kept(5999)]).toEqual(["Zoë Žižek", "Zoë Žižek"]);
    vcardCacheLimits.maxChars = 100_000;
    try {
      for (let n = 6000; n < 6005; n++) rememberVCard(`k${n}`, "x".repeat(30_000));
    } finally {
      vcardCacheLimits.maxChars = maxChars;
    }
    expect([5999, 6000, 6001, 6002, 6003, 6004].map((n) => kept(n)?.length)).toEqual([undefined, undefined, undefined, 30_000, 30_000, 30_000]);
  });

  it("reads a card back as it was just saved, created or deleted", async () => {
    dav.addBook("default", "Default", [["alice.vcf", ALICE]]);
    const [alice] = (await contactCardGet({ accountId: "7", ids: null }, ctx)).list;
    const rename = (full: string) => contactCardSet({ accountId: "7", update: { [alice!.id]: { "name/full": full } } }, ctx);

    expect((await rename("Alice One")).notUpdated).toBeNull();
    const back = await contactCardGet({ accountId: "7", ids: null }, ctx);
    expect(back.list.map((c) => c.name?.full)).toEqual(["Alice One"]);
    expect((await rename("Alice Two")).notUpdated).toBeNull();

    const made = await contactCardSet({ accountId: "7", create: { c: { name: { full: "Bob" } } }, destroy: [alice!.id] }, ctx);
    expect((await contactCardQuery({ accountId: "7" }, ctx)).ids).toEqual([made.created!["c"]!.id]);
  });

  it("names a book by its folder and notices changes when the server offers neither name nor ctag", async () => {
    const href = dav.addBook("synced", "", [["alice.vcf", ALICE]]);
    dav.books.get(href)!.bare = true;
    const first = await addressBookGet({ accountId: "7", ids: null }, ctx);
    expect(first.list.map((b) => b.name)).toEqual(["synced"]);
    resetCardDavCaches();
    expect((await addressBookGet({ accountId: "7", ids: null }, ctx)).state).toBe(first.state);
    dav.books.get(href)!.resources.get(href + "alice.vcf")!.etag = dav.nextEtag();
    resetCardDavCaches();
    expect((await addressBookGet({ accountId: "7", ids: null }, ctx)).state).not.toBe(first.state);
  });

  it("answers a change made elsewhere together with the state that has it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const href = dav.addBook("default", "Default", [["alice.vcf", ALICE]]);
      const { state } = await addressBookGet({ accountId: "7", ids: null }, ctx);
      vi.advanceTimersByTime(10_000);
      await contactCardGet({ accountId: "7", ids: null }, ctx);
      const card = dav.books.get(href)!.resources.get(href + "alice.vcf")!;
      card.data = card.data.replace("Alice Example", "Alice Elsewhere");
      card.etag = dav.nextEtag();
      vi.advanceTimersByTime(6_000);
      const got = await contactCardGet({ accountId: "7", ids: null }, ctx);
      expect(got.state).not.toBe(state);
      expect(got.list[0]!.name?.full).toBe("Alice Elsewhere");
    } finally {
      vi.useRealTimers();
    }
  });
});

async function ids(): Promise<{ bookId: string; cardIds: string[] }> {
  const books = await addressBookGet({ accountId: "7", ids: null }, ctx);
  const q = await contactCardQuery({ accountId: "7" }, ctx);
  return { bookId: books.list[0]!.id, cardIds: q.ids };
}

// -- ContactCard/query ----------------------------------------------------------

describe("ContactCard/query", () => {
  const vcard = (uid: string, ...lines: string[]) =>
    ["BEGIN:VCARD", "VERSION:4.0", `UID:${uid}`, ...lines, "END:VCARD", ""].join("\r\n");

  it("finds cards by uid, text and address book, and pages by anchor", async () => {
    dav.addBook("personal", "Personal", [
      ["1.vcf", vcard("u1", "FN:Anna Berg", "EMAIL:anna@example.test")],
      ["2.vcf", vcard("u2", "FN:Bernd Tal", "TEL:+49 30 88-44", "NOTE:Met Anna")],
    ]);
    const work = dav.addBook("work", "Work", [["3.vcf", vcard("u3", "FN:Carl Tal", "ORG:Berg GmbH")]]);
    const workId = Buffer.from(work).toString("base64url");
    const uids = async (filter: Record<string, unknown> | null) => {
      const { ids: found, total } = await contactCardQuery({ accountId: "7", filter }, ctx);
      expect(total).toBe(found.length);
      return (await contactCardGet({ accountId: "7", ids: found }, ctx)).list.map((c) => c.uid);
    };

    expect(await uids(null)).toEqual(["u1", "u2", "u3"]);
    expect(await uids({ uid: "u2" })).toEqual(["u2"]);
    expect(await uids({ uid: "new" })).toEqual([]);
    expect(await uids({ text: "BERG" })).toEqual(["u1", "u3"]);
    expect(await uids({ name: "anna" })).toEqual(["u1"]);
    expect(await uids({ phone: "308844" })).toEqual(["u2"]);
    expect(await uids({ inAddressBook: workId })).toEqual(["u3"]);
    expect(await uids({ operator: "AND", conditions: [{ text: "tal" }, { text: "anna" }] })).toEqual(["u2"]);
    expect(await uids({ operator: "OR", conditions: [{ uid: "u1" }, { inAddressBook: workId }] })).toEqual(["u1", "u3"]);
    expect(await uids({ operator: "NOT", conditions: [{ inAddressBook: workId, text: "berg" }] })).toEqual(["u1", "u2"]);

    // The page after a card, as a client reads a long list.
    const all = (await contactCardQuery({ accountId: "7" }, ctx)).ids;
    expect(await contactCardQuery({ accountId: "7", anchor: all[0]!, anchorOffset: 1, limit: 1 }, ctx)).toMatchObject({ position: 1, total: 3, ids: [all[1]] });
    expect(await contactCardQuery({ accountId: "7", anchor: all[2]!, anchorOffset: 1, limit: 1 }, ctx)).toMatchObject({ position: 3, ids: [] });
    await expect(contactCardQuery({ accountId: "7", anchor: "gone" }, ctx)).rejects.toMatchObject({ type: "anchorNotFound" });

    await expect(contactCardQuery({ accountId: "7", filter: { updatedAfter: "2026-01-01T00:00:00Z" } }, ctx)).rejects.toMatchObject({
      type: "unsupportedFilter",
    });
  });
});

// -- ContactCard/set ------------------------------------------------------------

describe("ContactCard/set", () => {
  it("creates a card with PUT + If-None-Match and returns a fetchable id", async () => {
    dav.addBook("personal", "Personal");
    const { bookId } = await ids();

    const res = await contactCardSet(
      {
        accountId: "7",
        create: {
          "new-contact": {
            "@type": "Card",
            uid: "urn:uuid:new-1",
            addressBookIds: { [bookId]: true },
            name: { components: [{ kind: "given", value: "Bob" }, { kind: "surname", value: "Builder" }] },
            emails: { e1: { address: "bob@example.test", contexts: { work: true } } },
            phones: { p1: { number: "+1 555 0100", features: { mobile: true } } },
          },
        },
      },
      ctx,
    );

    expect(res.notCreated).toBeNull();
    const created = res.created?.["new-contact"];
    expect(created?.id).toBeTruthy();
    expect(res.newState).not.toBe(res.oldState);

    const put = dav.calls.find((c) => c.method === "PUT");
    expect(put?.headers["if-none-match"]).toBe("*");
    expect(put?.headers["content-type"]).toMatch(/^text\/vcard/);
    expect(put?.body).toContain("UID:urn:uuid:new-1");
    expect(put?.body).toContain("FN:Bob Builder");
    expect(put?.body).toContain("N:Builder;Bob;;;");
    expect(put?.body).toContain("EMAIL;TYPE=work:bob@example.test");
    expect(put?.body).toContain("TEL;TYPE=cell:+1 555 0100");

    // The id round-trips through ContactCard/get (what webmail does next).
    const got = await contactCardGet({ accountId: "7", ids: [created!.id] }, ctx);
    expect(got.notFound).toEqual([]);
    expect(got.list[0]).toMatchObject({
      id: created!.id,
      uid: "urn:uuid:new-1",
      name: { full: "Bob Builder" },
      addressBookIds: { [bookId]: true },
    });
  });

  it("falls back to the first address book and mints a uid when none is given", async () => {
    dav.addBook("personal", "Personal");
    const res = await contactCardSet(
      { accountId: "7", create: { c: { name: { full: "No Book" } } } },
      ctx,
    );
    expect(res.created?.["c"]?.uid).toMatch(/^urn:uuid:/);
    const put = dav.calls.find((c) => c.method === "PUT");
    expect(put?.path.startsWith(`${HOME}personal/`)).toBe(true);
  });

  it("auto-creates a default book when the account has none (fresh Radicale)", async () => {
    const res = await contactCardSet(
      { accountId: "7", create: { c: { name: { full: "First Ever" } } } },
      ctx,
    );
    expect(res.notCreated).toBeNull();
    const mkcol = dav.calls.find((c) => c.method === "MKCOL");
    expect(mkcol?.path).toBe(`${HOME}contacts/`);
    expect(mkcol?.body).toContain("<D:displayname>Contacts</D:displayname>");
    const put = dav.calls.find((c) => c.method === "PUT");
    expect(put?.path.startsWith(`${HOME}contacts/`)).toBe(true);
    const books = await addressBookGet({ accountId: "7", ids: null }, ctx);
    expect(books.list.map((b) => b.name)).toEqual(["Contacts"]);
  });

  it("does not auto-create a book when an explicit (unknown) addressBookId is given", async () => {
    const res = await contactCardSet(
      { accountId: "7", create: { c: { name: { full: "Nowhere" }, addressBookIds: { bogus: true } } } },
      ctx,
    );
    expect(res.notCreated?.["c"]).toMatchObject({ type: "invalidProperties", properties: ["addressBookIds"] });
    expect(dav.calls.some((c) => c.method === "PUT" || c.method === "MKCOL")).toBe(false);
  });

  it("updates in place, preserving unmodelled properties and using If-Match", async () => {
    dav.addBook("personal", "Personal", [["alice.vcf", ALICE]]);
    const { cardIds } = await ids();
    const [aliceId] = cardIds;

    const res = await contactCardSet(
      {
        accountId: "7",
        update: {
          [aliceId!]: {
            id: aliceId, // echoed back unchanged — must be tolerated
            uid: "alice-uid",
            name: { full: "Alice Changed", components: [{ kind: "given", value: "Alice" }, { kind: "surname", value: "Changed" }] },
            "emails/e1/address": "alice+new@example.test",
            notes: { n1: { note: "line one\nline two" } },
          },
        },
      },
      ctx,
    );

    expect(res.notUpdated).toBeNull();
    expect(res.updated).toEqual({ [aliceId!]: null });

    const put = dav.calls.find((c) => c.method === "PUT")!;
    expect(put.headers["if-match"]).toBe('"e1"');
    expect(put.body).toContain("FN:Alice Changed");
    expect(put.body).toContain("EMAIL;TYPE=work:alice+new@example.test");
    expect(put.body).toContain("NOTE:line one\\nline two");
    // Properties we don't model survive the round trip.
    expect(put.body).toContain("PHOTO;ENCODING=b;TYPE=JPEG:/9j/4AAQSkZJRg==");
    expect(put.body).toContain("X-CUSTOM-THING:keep me");
    expect(put.body).toContain("UID:alice-uid");
    expect(put.body.match(/^FN:/gm)).toHaveLength(1);
  });

  const MOVER = ["BEGIN:VCARD", "VERSION:4.0", "UID:m", "FN:Mo", "N:Mo;;;;", 'ADR;TYPE=home;LABEL="Altweg 1, Berlin":;;Altweg 1;Berlin;;10115;Germany', 'TEL;TYPE="voice,home":+49 30 1', "END:VCARD", ""].join("\r\n");
  const NEW_PLACE = [{ kind: "name", value: "Neuweg" }, { kind: "number", value: "2" }, { kind: "locality", value: "Bonn" }, { kind: "country", value: "Germany" }];
  it.each<[string, (a: Record<string, unknown>) => Record<string, unknown>, string]>([
    ["the components", () => ({ "addresses/a1/components": NEW_PLACE }), "ADR;TYPE=home:;;Neuweg 2;Bonn;;;Germany"],
    ["the address as it was read, with other components", (a) => ({ addresses: { a1: { ...a, components: NEW_PLACE } } }), "ADR;TYPE=home:;;Neuweg 2;Bonn;;;Germany"],
    ["something else of it", () => ({ "addresses/a1/contexts": { work: true } }), "ADR;TYPE=work;LABEL=\"Altweg 1, Berlin\":;;Altweg 1;Berlin;;10115;Germany"],
    ["the address without its plain fields, as webmails do for one nobody touched", ({ components, full, contexts }) => ({ addresses: { a1: { components, full, contexts } } }), "ADR;TYPE=home;LABEL=\"Altweg 1, Berlin\":;;Altweg 1;Berlin;;10115;Germany"],
    ["that a plain field goes", () => ({ "addresses/a1/postcode": null }), "ADR;TYPE=home:;;Altweg 1;Berlin;;;Germany"],
    ["the address with one plain field less", ({ postcode: _gone, ...a }) => ({ addresses: { a1: a } }), "ADR;TYPE=home:;;Altweg 1;Berlin;;;Germany"],
    ["a plain field", () => ({ "addresses/a1/street": "Neuweg 2" }), "ADR;TYPE=home:;;Neuweg 2;Berlin;;10115;Germany"],
  ])("changes an address when a client sends %s", async (_what, patch, line) => {
    dav.addBook("personal", "Personal", [["mo.vcf", MOVER]]);
    const { list } = await contactCardGet({ accountId: "7", ids: null }, ctx);
    const res = await contactCardSet({ accountId: "7", update: { [list[0]!.id]: patch(list[0]!.addresses!.a1!) } }, ctx);
    expect(res.notUpdated).toBeNull();
    expect(dav.calls.find((c) => c.method === "PUT")!.body.replace(/\r\n /g, "")).toContain(`${line}\r\n`);
  });

  it("removes the only plain field an address has", async () => {
    dav.addBook("personal", "Personal", [["mo.vcf", MOVER.replace(/ADR.*/, "ADR:PO 1;;;Berlin;;;")]]);
    const { cardIds } = await ids();
    await contactCardSet({ accountId: "7", update: { [cardIds[0]!]: { "addresses/a1/locality": null } } }, ctx);
    expect(dav.calls.find((c) => c.method === "PUT")!.body).toContain("ADR:PO 1;;;;;;\r\n");
  });

  // What clients were given before #157, or make of it.
  it.each<[unknown, string]>([
    ["1604-02-29", "BDAY;X-APPLE-OMIT-YEAR=1604;VALUE=date:1604-02-29"],
    ["1604-02-28", "BDAY;X-APPLE-OMIT-YEAR=1604:1604-02-28"],
    [{ "@type": "PartialDate", year: 1604, month: 2, day: 28 }, "BDAY;X-APPLE-OMIT-YEAR=1604:1604-02-28"],
    [{ "@type": "PartialDate", year: 1984, month: 2, day: 29 }, "BDAY:19840229"],
  ])("makes no birth year of the one an iPhone's card leaves out, when a client sends %j", async (date, line) => {
    dav.addBook("personal", "Personal", [["mo.vcf", ALICE.replace("VERSION:4.0", "VERSION:3.0").replace("X-CUSTOM", "BDAY;X-APPLE-OMIT-YEAR=1604;VALUE=date:1604-02-29\r\nX-CUSTOM")]]);
    const { cardIds } = await ids();
    await contactCardSet({ accountId: "7", update: { [cardIds[0]!]: { "anniversaries/b1/date": date } } }, ctx);
    expect(dav.calls.find((c) => c.method === "PUT")!.body).toContain(`${line}\r\n`);
  });

  it("takes the components of a new address before its plain fields, and those where it has no component", async () => {
    dav.addBook("personal", "Personal");
    await contactCardSet({ accountId: "7", create: { c: { name: { full: "Mo" }, addresses: { a: { street: "Altweg 1", postcode: "53111", components: NEW_PLACE } } } } }, ctx);
    expect(dav.calls.find((c) => c.method === "PUT")!.body).toContain("ADR:;;Neuweg 2;Bonn;;53111;Germany");
  });

  it("keeps the types of a changed number that another program wrote in one pair of quotes", async () => {
    dav.addBook("personal", "Personal", [["mo.vcf", MOVER]]);
    const { cardIds } = await ids();
    await contactCardSet({ accountId: "7", update: { [cardIds[0]!]: { "phones/p1/number": "+49 30 2" } } }, ctx);
    expect(dav.calls.find((c) => c.method === "PUT")!.body).toContain("TEL;TYPE=home,voice:+49 30 2");
  });

  it("names the properties it can't store and leaves the card as it was", async () => {
    dav.addBook("personal", "Personal", [["alice.vcf", ALICE]]);
    const { cardIds } = await ids();
    const res = await contactCardSet(
      {
        accountId: "7",
        create: { c: { name: { full: "Bob" }, version: "1.0", language: null, localizations: { de: {} }, media: { p: { kind: "photo", blobId: "b1" } } } },
        update: { [cardIds[0]!]: { "name/full": "Al", "vendor.example:x": 1 } },
      },
      ctx,
    );
    expect(res.notCreated?.["c"]).toMatchObject({ type: "invalidProperties", properties: ["localizations", "media"] });
    expect(res.notUpdated?.[cardIds[0]!]).toMatchObject({ type: "invalidProperties", properties: ["vendor.example:x"] });
    expect(dav.calls.some((c) => c.method === "PUT")).toBe(false);
  });

  it("removes a sub-property when patched with null", async () => {
    dav.addBook("personal", "Personal", [["alice.vcf", ALICE]]);
    const { cardIds } = await ids();
    const res = await contactCardSet({ accountId: "7", update: { [cardIds[0]!]: { "emails/e1": null } } }, ctx);
    expect(res.updated).toEqual({ [cardIds[0]!]: null });
    const put = dav.calls.find((c) => c.method === "PUT")!;
    expect(put.body).not.toContain("EMAIL");
  });

  it("refuses to move a card between books or change its uid", async () => {
    dav.addBook("personal", "Personal", [["alice.vcf", ALICE]]);
    const other = dav.addBook("other", "Other");
    const { cardIds } = await ids();
    const otherId = Buffer.from(other, "utf8").toString("base64url");
    const res = await contactCardSet(
      {
        accountId: "7",
        update: {
          [cardIds[0]!]: { addressBookIds: { [otherId]: true } },
        },
      },
      ctx,
    );
    expect(res.notUpdated?.[cardIds[0]!]).toMatchObject({ type: "invalidProperties", properties: ["addressBookIds"] });
    expect(dav.calls.some((c) => c.method === "PUT")).toBe(false);
  });

  it("reports stateMismatch when the server-side ETag moved underneath us", async () => {
    dav.addBook("personal", "Personal", [["alice.vcf", ALICE]]);
    const { cardIds } = await ids();
    // Simulate another client editing between our read and our write.
    const originalHandle = dav.handle.bind(dav);
    dav.handle = (method, url, headers, body) => {
      if (method === "PUT") {
        const book = dav.books.get(`${HOME}personal/`)!;
        const r = book.resources.get(`${HOME}personal/alice.vcf`)!;
        r.etag = '"moved"';
      }
      return originalHandle(method, url, headers, body);
    };
    const res = await contactCardSet({ accountId: "7", update: { [cardIds[0]!]: { name: { full: "X" } } } }, ctx);
    expect(res.notUpdated?.[cardIds[0]!]?.type).toBe("stateMismatch");
  });

  it("destroys via DELETE and reports unknown ids as notFound", async () => {
    dav.addBook("personal", "Personal", [["alice.vcf", ALICE]]);
    const { cardIds } = await ids();
    const bogus = Buffer.from(`${HOME}personal/\n${HOME}personal/nope.vcf`).toString("base64url");
    const res = await contactCardSet({ accountId: "7", destroy: [cardIds[0]!, bogus, "garbage"] }, ctx);
    // A DELETE on a missing resource is idempotent success on the DAV side;
    // ids that don't decode to a known book are notFound.
    expect(res.destroyed).toEqual([cardIds[0]!, bogus]);
    expect(res.notDestroyed).toEqual({ garbage: { type: "notFound" } });
    expect(dav.books.get(`${HOME}personal/`)!.resources.size).toBe(0);
  });

  it("honours ifInState", async () => {
    dav.addBook("personal", "Personal", [["alice.vcf", ALICE]]);
    await expect(
      contactCardSet({ accountId: "7", ifInState: "stale", destroy: [] }, ctx),
    ).rejects.toMatchObject({ type: "stateMismatch" });
  });

  it("rejects a foreign accountId", async () => {
    await expect(contactCardSet({ accountId: "8" }, ctx)).rejects.toMatchObject({ type: "accountNotFound" });
  });
});

// -- AddressBook/set ------------------------------------------------------------

describe("AddressBook/set", () => {
  it("creates a collection with extended MKCOL and returns server-set props", async () => {
    dav.addBook("personal", "Personal");
    const res = await addressBookSet(
      { accountId: "7", create: { "new-book": { name: "Work Friends", description: "colleagues" } } },
      ctx,
    );
    expect(res.notCreated).toBeNull();
    const created = res.created?.["new-book"];
    expect(created?.id).toBe(Buffer.from(`${HOME}work-friends/`).toString("base64url"));
    expect(created).toMatchObject({ isDefault: false, myRights: { mayRead: true, mayWrite: true, mayShare: false, mayDelete: true } });
    expect(created.myRights).not.toHaveProperty("mayAdmin");

    const mkcol = dav.calls.find((c) => c.method === "MKCOL")!;
    expect(mkcol.path).toBe(`${HOME}work-friends/`);
    expect(mkcol.body).toContain("<C:addressbook/>");
    expect(mkcol.body).toContain("<D:displayname>Work Friends</D:displayname>");
    expect(mkcol.body).toContain("<C:addressbook-description>colleagues</C:addressbook-description>");

    const books = await addressBookGet({ accountId: "7", ids: null }, ctx);
    expect(books.list.map((b) => b.name)).toEqual(["Personal", "Work Friends"]);
  });

  it("falls back to a UUID slug for non-ASCII or colliding names", async () => {
    dav.addBook("personal", "Personal");
    const res = await addressBookSet(
      { accountId: "7", create: { a: { name: "Personal" }, b: { name: "Freunde – Zürich" } } },
      ctx,
    );
    expect(res.notCreated).toBeNull();
    const paths = dav.calls.filter((c) => c.method === "MKCOL").map((c) => c.path);
    expect(paths[0]).toMatch(new RegExp(`^${HOME}[0-9a-f-]{36}/$`));
    expect(paths[1]).toBe(`${HOME}freunde-z-rich/`);
  });

  it("renames via PROPPATCH and ignores client-only preferences", async () => {
    const href = dav.addBook("personal", "Personal");
    const id = Buffer.from(href).toString("base64url");
    const res = await addressBookSet(
      { accountId: "7", update: { [id]: { name: "Renamed", isDefault: true, color: "#f00" } } },
      ctx,
    );
    expect(res.updated).toEqual({ [id]: null });
    expect(dav.books.get(href)!.displayName).toBe("Renamed");
    const pp = dav.calls.find((c) => c.method === "PROPPATCH")!;
    expect(pp.body).toContain("<D:displayname>Renamed</D:displayname>");
  });

  describe("onSuccessSetIsDefault", () => {
    const idOf = (href: string) => Buffer.from(href).toString("base64url");
    let dir: string;
    let store: Store;
    let own: ContactCtx;
    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "contacts-"));
      store = new Store(dir);
      own = { ...ctx, account: store.upsertAccount({ slug: "test:u", kind: "test", host: "dav.example", username: "u", vault: Buffer.alloc(0) }), store };
    });
    afterEach(() => {
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const setBooks = (args: Record<string, unknown>) => addressBookSet({ accountId: String(own.account.id), ...args }, own);
    const chosen = async () => (await addressBookGet({ accountId: String(own.account.id), ids: null }, own)).list.filter((b) => b.isDefault).map((b) => b.name);

    it("makes another book the default, for the account and for new contacts", async () => {
      const personal = dav.addBook("personal", "Personal");
      const work = dav.addBook("work", "Work");
      expect(await chosen()).toEqual(["Personal"]);
      const res = await setBooks({ onSuccessSetIsDefault: idOf(work) });
      expect(res.updated).toEqual({ [idOf(work)]: { isDefault: true }, [idOf(personal)]: { isDefault: false } });
      // Other clients are told: the state moved, and an older one is no longer current.
      const accountId = String(own.account.id);
      expect(res.newState).not.toBe(res.oldState);
      expect((await addressBookGet({ accountId, ids: null }, own)).state).toBe(res.newState);
      await expect(addressBookChanges({ accountId, sinceState: res.oldState }, own)).rejects.toMatchObject({ type: "cannotCalculateChanges" });
      expect(await addressBookChanges({ accountId, sinceState: res.newState }, own)).toMatchObject({ newState: res.newState, updated: [] });
      // The cards have a state of their own, which the choice doesn't move.
      const cards = (await contactCardGet({ accountId, ids: [] }, own)).state;
      expect(await contactCardChanges({ accountId, sinceState: cards }, own)).toMatchObject({ newState: cards, updated: [] });
      expect(await chosen()).toEqual(["Work"]);
      const card = await contactCardSet({ accountId: String(own.account.id), create: { c: { name: { full: "Bob" } } } }, own);
      expect(card.notCreated).toBeNull();
      expect(dav.books.get(work)!.resources.size).toBe(1);
      expect((await setBooks({ onSuccessSetIsDefault: idOf(work) })).updated).toBeNull();
      // Another account keeps its own.
      const other = (await addressBookGet({ accountId: "7", ids: null }, ctx)).list.find((b) => b.isDefault);
      expect(other?.name).toBe("Personal");
    });

    it("takes a book created in the same call, and falls back once the chosen one is deleted", async () => {
      const personal = dav.addBook("personal", "Personal");
      const res = await setBooks({ create: { n: { name: "Family" } }, onSuccessSetIsDefault: "#n" });
      expect(res.created?.["n"]?.isDefault).toBe(true);
      expect(res.updated).toEqual({ [idOf(personal)]: { isDefault: false } });
      expect(await chosen()).toEqual(["Family"]);
      await setBooks({ destroy: [res.created!["n"]!.id] });
      expect(await chosen()).toEqual(["Personal"]);
    });

    it("ignores an unknown and a read-only book, and changes nothing when a write failed", async () => {
      dav.addBook("personal", "Personal");
      const work = dav.addBook("work", "Work");
      const shared = dav.addBook("shared", "Shared");
      dav.books.get(shared)!.privileges = ["read"];
      expect((await setBooks({ onSuccessSetIsDefault: idOf("/nope/") })).updated).toBeNull();
      expect((await setBooks({ onSuccessSetIsDefault: idOf(shared) })).updated).toBeNull();
      const failed = await setBooks({ create: { x: { name: " " } }, onSuccessSetIsDefault: idOf(work) });
      expect(failed.notCreated?.["x"]).toBeDefined();
      expect(await chosen()).toEqual(["Personal"]);
    });

    it("refuses what is no id before anything is written", async () => {
      dav.addBook("personal", "Personal");
      await expect(setBooks({ create: { n: { name: "Family" } }, onSuccessSetIsDefault: 5 })).rejects.toMatchObject({ type: "invalidArguments" });
      expect(dav.books.size).toBe(1);
    });

    it("passes over the chosen book while it can't be written to", async () => {
      dav.addBook("personal", "Personal");
      const work = dav.addBook("work", "Work");
      await setBooks({ onSuccessSetIsDefault: idOf(work) });
      dav.books.get(work)!.privileges = ["read"];
      resetCardDavCaches();
      expect(await chosen()).toEqual(["Personal"]);
    });
  });

  it("rejects unsupported properties and empty names", async () => {
    const href = dav.addBook("personal", "Personal");
    const id = Buffer.from(href).toString("base64url");
    const res = await addressBookSet(
      {
        accountId: "7",
        create: { x: { name: "   " } },
        update: { [id]: { "shareWith/someone": { mayRead: true } } },
      },
      ctx,
    );
    expect(res.notCreated?.["x"]).toMatchObject({ type: "invalidProperties", properties: ["name"] });
    expect(res.notUpdated?.[id]).toMatchObject({ type: "invalidProperties", properties: ["shareWith/someone"] });
  });

  it("refuses to destroy a non-empty book unless onDestroyRemoveContents", async () => {
    const href = dav.addBook("personal", "Personal", [["alice.vcf", ALICE]]);
    const id = Buffer.from(href).toString("base64url");

    const refused = await addressBookSet({ accountId: "7", destroy: [id] }, ctx);
    expect(refused.notDestroyed).toEqual({ [id]: { type: "addressBookHasContents" } });
    expect(dav.books.has(href)).toBe(true);

    const ok = await addressBookSet({ accountId: "7", destroy: [id], onDestroyRemoveContents: true }, ctx);
    expect(ok.destroyed).toEqual([id]);
    expect(dav.books.has(href)).toBe(false);
  });
});

describe("the webmail's book of trusted senders", () => {
  const NEW = { accountId: "7", create: { c: { name: { full: "Bob" } } } };
  const books = async () => (await addressBookGet({ accountId: "7", ids: null }, ctx)).list.map((b) => [b.name, b.isDefault]);
  const putIn = () => dav.calls.filter((c) => c.method === "PUT").map((c) => c.path.slice(0, c.path.lastIndexOf("/") + 1));

  it.each([
    ["first", ["Trusted Senders", "Contacts", "Family"]],
    ["last", ["Contacts", "Family", "Trusted Senders"]],
  ])("is not the default when the server lists it %s", async (_where, names) => {
    for (const name of names) dav.addBook(name.toLowerCase().replace(" ", "-"), name);
    expect(await books()).toEqual(names.map((n) => [n, n === "Contacts"]));
    expect((await contactCardSet(NEW, ctx)).notCreated).toBeNull();
    expect(putIn()).toEqual([`${HOME}contacts/`]);
  });

  it("leaves the default to the book the server names, when that one can be written to", async () => {
    dav.addBook("contacts", "Contacts");
    dav.defaultBook = dav.addBook("family", "Family");
    expect(await books()).toEqual([["Contacts", false], ["Family", true]]);
    resetCardDavCaches();
    dav.books.get(dav.defaultBook)!.privileges = ["read"];
    expect(await books()).toEqual([["Contacts", true], ["Family", false]]);
  });

  it("gets a book for contacts beside it when it is the only one", async () => {
    const trusted = dav.addBook("trusted-senders", "Trusted Senders");
    expect(await books()).toEqual([["Trusted Senders", false], ["Contacts", true]]);
    await contactCardSet(NEW, ctx);
    // A trusted sender names the book and stays in it.
    await contactCardSet({ accountId: "7", create: { t: { name: { full: "T" }, addressBookIds: { [Buffer.from(trusted).toString("base64url")]: true } } } }, ctx);
    expect(putIn()).toEqual([`${HOME}contacts/`, trusted]);
  });

  it("gets that book from a new contact too, and once for requests that come in at once", async () => {
    dav.addBook("trusted-senders", "Trusted Senders");
    const [card, list, other] = await Promise.all([contactCardSet(NEW, ctx), books(), books()]);
    expect(card.notCreated).toBeNull();
    expect(putIn()).toEqual([`${HOME}contacts/`]);
    for (const l of [list, other]) expect(l).toEqual([["Trusted Senders", false], ["Contacts", true]]);
    expect(dav.calls.filter((c) => c.method === "MKCOL")).toHaveLength(1);
  });

  it("gets that book beside one that can only be read", async () => {
    dav.books.get(dav.addBook("company", "Company"))!.privileges = ["read"];
    dav.addBook("trusted-senders", "Trusted Senders");
    expect(await books()).toEqual([["Company", false], ["Trusted Senders", false], ["Contacts", true]]);
  });

  it.each([
    ["it is at contacts/ itself", "contacts", []],
    ["a calendar has contacts/", "trusted-senders", [`${HOME}contacts/`]],
  ])("gets that book at a free path when %s", async (_why, slug, taken) => {
    dav.addBook(slug, "Trusted Senders");
    dav.taken = new Set(taken);
    expect(await books()).toEqual([["Trusted Senders", false], ["Contacts", true]]);
    expect([...dav.books.keys()]).toEqual([`${HOME}${slug}/`, `${HOME}contacts-2/`]);
  });

  it.each([
    ["refuses another book", 71, 61, () => { dav.noBooks = 403; }],
    ["has no free path for one", 72, 61, () => { dav.taken = new Set(["contacts/", "contacts-2/", "contacts-3/"].map((p) => HOME + p)); }],
    ["is out of order", 73, 2, () => { dav.noBooks = 503; }],
  ])("stays the default where the server %s, which is asked again later (%i: after %i minutes)", async (_what, id, minutes, prepare) => {
    // An account of its own: the answer is remembered.
    const own: ContactCtx = { ...ctx, account: { id, username: "u" } as AccountRow };
    const list = async () => (await addressBookGet({ accountId: String(id), ids: null }, own)).list.map((b) => [b.name, b.isDefault]);
    const asked = () => dav.calls.filter((c) => c.method === "MKCOL").length;
    const trusted = dav.addBook("trusted-senders", "Trusted Senders");
    prepare();
    expect(await list()).toEqual([["Trusted Senders", true]]);
    const once = asked();
    expect(once).toBeGreaterThan(0);
    const res = await contactCardSet({ accountId: String(id), create: { a: { name: { full: "A" } }, b: { name: { full: "B" } } } }, own);
    expect(res.notCreated).toBeNull();
    expect(putIn()).toEqual([trusted, trusted]);
    expect(await list()).toEqual([["Trusted Senders", true]]);
    expect(asked()).toBe(once);

    const later = Date.now() + minutes * 60 * 1000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(later);
    dav.noBooks = 0;
    dav.taken = new Set();
    try {
      expect(await list()).toEqual([["Trusted Senders", false], ["Contacts", true]]);
    } finally {
      clock.mockRestore();
    }
  });
});

describe("read-only address book", () => {
  const idOf = (href: string) => Buffer.from(href).toString("base64url");

  it("announces myRights from the reported privileges", async () => {
    const ro = dav.addBook("ro", "RO");
    dav.books.get(ro)!.privileges = ["read"];
    const rw = dav.addBook("rw", "RW");
    dav.books.get(rw)!.privileges = ["read", "write-content"];
    dav.addBook("plain", "Plain");
    const books = await addressBookGet({ accountId: "7", ids: null }, ctx);
    expect(books.list.map((b) => [b.name, b.myRights.mayWrite, b.myRights.mayDelete])).toEqual([
      ["RO", false, false],
      ["RW", true, true],
      ["Plain", true, true],
    ]);
  });

  it("takes the first writable book as the default", async () => {
    const system = dav.addBook("a-system", "Accounts");
    dav.books.get(system)!.privileges = ["read"];
    const own = dav.addBook("contacts", "Contacts");
    dav.books.get(own)!.privileges = ["read", "write"];
    const books = await addressBookGet({ accountId: "7", ids: null }, ctx);
    expect(books.list.map((b) => [b.name, b.isDefault])).toEqual([
      ["Accounts", false],
      ["Contacts", true],
    ]);
    const res = await contactCardSet({ accountId: "7", create: { c: { name: { full: "Bob" } } } }, ctx);
    expect(res.created?.c).toBeDefined();
    expect(dav.calls.filter((c) => c.method === "PUT").map((c) => c.path.startsWith(own))).toEqual([true]);
  });

  it("keeps the first book as the default when none can be written to", async () => {
    const ro = dav.addBook("ro", "RO");
    dav.books.get(ro)!.privileges = ["read"];
    const books = await addressBookGet({ accountId: "7", ids: null }, ctx);
    expect(books.list.map((b) => b.isDefault)).toEqual([true]);
    const res = await contactCardSet({ accountId: "7", create: { c: { name: { full: "Bob" } } } }, ctx);
    expect(res.notCreated?.c?.type).toBe("forbidden");
  });

  it("refuses writes into a read-only book before they reach the server", async () => {
    const system = dav.addBook("z-server-generated--system", "Accounts", [["alice.vcf", ALICE]]);
    dav.books.get(system)!.privileges = ["read"];
    const [cardId] = (await contactCardGet({ accountId: "7", ids: null }, ctx)).list.map((c) => c.id as string);
    const create = await contactCardSet({ accountId: "7", create: { c: { addressBookIds: { [idOf(system)]: true }, name: { full: "Bob" } } } }, ctx);
    const update = await contactCardSet({ accountId: "7", update: { [cardId!]: { "name/full": "Al" } } }, ctx);
    const destroy = await contactCardSet({ accountId: "7", destroy: [cardId!] }, ctx);
    expect(create.notCreated?.c?.type).toBe("forbidden");
    expect(update.notUpdated?.[cardId!]?.type).toBe("forbidden");
    expect(destroy.notDestroyed?.[cardId!]?.type).toBe("forbidden");
    expect(dav.calls.filter((c) => c.method === "PUT" || c.method === "DELETE")).toEqual([]);
  });
});

// -- patch helper ---------------------------------------------------------------

describe("applyPatch", () => {
  it("sets nested paths, replaces top-level keys, and deletes on null", () => {
    const o: Record<string, unknown> = { emails: { e1: { address: "a@x" }, e2: { address: "b@x" } }, name: { full: "A" } };
    applyPatch(o, { "emails/e1/address": "z@x", "emails/e2": null, name: { full: "B" }, "notes/n1": { note: "hi" } });
    expect(o).toEqual({ emails: { e1: { address: "z@x" } }, name: { full: "B" }, notes: { n1: { note: "hi" } } });
  });

  it("rejects empty path segments", () => {
    expect(() => applyPatch({}, { "a//b": 1 })).toThrow(/bad path/);
  });
});

it("keeps entry ids stable on replace and reports re-keyed maps on remove", async () => {
  const logo = "https://example.test/logo";
  const cardText = ALICE.replace(
    "END:VCARD",
    `LOGO:${logo}\r\nIMPP:xmpp:one@example.test\r\nIMPP:xmpp:two@example.test\r\nEND:VCARD`,
  );
  dav.addBook("default", "Default", [["alice.vcf", cardText]]);
  const [id] = (await ids()).cardIds;
  const replace = await contactCardSet(
    {
      accountId: "7",
      update: { [id!]: { "media/m1/uri": "https://example.test/new", "onlineServices/os1/uri": "xmpp:changed@example.test" } },
    },
    ctx,
  );
  expect(replace.updated).toEqual({ [id!]: null });
  const remove = await contactCardSet(
    { accountId: "7", update: { [id!]: { "media/m1": null, "onlineServices/os1": null } } },
    ctx,
  );
  expect(remove.updated?.[id!]).toMatchObject({
    media: { m1: { kind: "logo", uri: logo } },
    onlineServices: { os1: { uri: "xmpp:two@example.test" } },
  });
  const [card] = (await contactCardGet({ accountId: "7", ids: [id!] }, ctx)).list;
  expect(card!.media).toEqual({ m1: expect.objectContaining({ kind: "logo", uri: logo }) });
  expect(card!.onlineServices).toEqual({ os1: expect.objectContaining({ uri: "xmpp:two@example.test" }) });
});

it("creates contacts inside a book listed without a trailing slash", async () => {
  const path = dav.addBook("personal", "Personal");
  dav.books.set(path.slice(0, -1), dav.books.get(path)!);
  dav.books.delete(path);
  const created = await contactCardSet({ accountId: "7", create: { a: { name: { full: "Ana" } } } }, ctx);
  expect(created.notCreated).toBeNull();
  expect(dav.calls.find((c) => c.method === "PUT")!.path.startsWith(path)).toBe(true);
});

it.each(['"fresh"', null])("updates a card missing its multiget etag using GET body and etag %s", async (tag) => {
  const path = dav.addBook("personal", "Personal", [["alice.vcf", ALICE]]);
  const resource = dav.books.get(path)!.resources.get(path + "alice.vcf")!;
  resource.etag = "";
  const [id] = (await ids()).cardIds;
  const handle = dav.handle.bind(dav);
  dav.handle = (method, url, headers, body) => {
    if (method === "GET") {
      resource.etag = tag ?? "";
      resource.data = ALICE.replace("keep me", "latest");
      return new Response(resource.data, { headers: tag ? { etag: tag } : {} });
    }
    return handle(method, url, headers, body);
  };
  const result = await contactCardSet({ accountId: "7", update: { [id!]: { "name/full": "Ana" } } }, ctx);
  expect(result.notUpdated).toBeNull();
  const put = dav.calls.find((c) => c.method === "PUT")!;
  expect(put.headers["if-none-match"]).toBeUndefined();
  expect(put.headers["if-match"]).toBe(tag ?? undefined);
  expect(dav.books.get(path)!.resources.get(path + "alice.vcf")!.data).toContain("X-CUSTOM-THING:latest");
});

it("rejects custom labels on phone and email entries that serializeVCard cannot store", async () => {
  dav.addBook("personal", "Personal", [["alice.vcf", ALICE]]);
  const [id] = (await ids()).cardIds;
  const created = await contactCardSet(
    { accountId: "7", create: { c: { name: { full: "Bob" }, phones: { p1: { number: "+49 30 1", label: "Direct" } } } } },
    ctx,
  );
  const updated = await contactCardSet(
    { accountId: "7", update: { [id!]: { "emails/e1/label": "Billing" } } },
    ctx,
  );
  expect(created.notCreated?.c).toMatchObject({ type: "invalidProperties", properties: ["phones"] });
  expect(updated.notUpdated?.[id!]).toMatchObject({ type: "invalidProperties", properties: ["emails"] });
  expect(dav.calls.some((c) => c.method === "PUT")).toBe(false);
});

it("sees remote CardDAV changes immediately in /changes, ifInState, and ContactCard/set updates", async () => {
  const href = dav.addBook("personal", "Personal", [["alice.vcf", ALICE]]);
  const first = await contactCardGet({ accountId: "7", ids: null }, ctx);
  const id = first.list[0]!.id;
  // Another device edits Alice on the server right away (within the 15s list cache TTL).
  const card = dav.books.get(href)!.resources.get(href + "alice.vcf")!;
  card.data = card.data.replace("X-CUSTOM-THING:keep me", "X-CUSTOM-THING:remote edit");
  card.etag = dav.nextEtag();

  await expect(addressBookChanges({ accountId: "7", sinceState: first.state }, ctx)).rejects.toMatchObject({ type: "cannotCalculateChanges" });
  await expect(contactCardChanges({ accountId: "7", sinceState: first.state }, ctx)).rejects.toMatchObject({ type: "cannotCalculateChanges" });
  await expect(contactCardQueryChanges({ accountId: "7", sinceQueryState: first.state }, ctx)).rejects.toMatchObject({ type: "cannotCalculateChanges" });
  await expect(
    contactCardSet({ accountId: "7", ifInState: first.state, update: { [id]: { "name/full": "Local" } } }, ctx),
  ).rejects.toMatchObject({ type: "stateMismatch" });

  // Without ifInState, updating Alice must fetch the server's latest body and etag rather than cached data.
  const updated = await contactCardSet({ accountId: "7", update: { [id]: { "name/full": "Local" } } }, ctx);
  expect(updated.notUpdated).toBeNull();
  expect(dav.books.get(href)!.resources.get(href + "alice.vcf")!.data).toContain("X-CUSTOM-THING:remote edit");
});

it("ignores the address book itself when PROPFIND lists it without resourcetype and with an alternate href", async () => {
  const href = dav.addBook("personal", "Personal", [["alice.vcf", ALICE]]);
  const realHandle = dav.handle.bind(dav);
  dav.handle = (method, url, headers, body) => {
    const res = realHandle(method, url, headers, body);
    if (method === "PROPFIND" && decodeURIComponent(new URL(url).pathname) === href && headers["depth"] === "1") {
      return new Response(
        `<?xml version="1.0"?><D:multistatus xmlns:D="DAV:">` +
          `<D:response><D:href>http://carddav.test${href.replace(/\/$/, "")}</D:href><D:propstat><D:prop><D:getetag>"book"</D:getetag></D:prop></D:propstat></D:response>` +
          `<D:response><D:href>${href}alice.vcf</D:href><D:propstat><D:prop><D:resourcetype/><D:getetag>"e1"</D:getetag></D:prop></D:propstat></D:response>` +
        `</D:multistatus>`,
        { status: 207, headers: { "content-type": "application/xml" } },
      );
    }
    return res;
  };
  const q = await contactCardQuery({ accountId: "7" }, ctx);
  expect(q.ids).toEqual([Buffer.from(`${href}\n${href}alice.vcf`, "utf8").toString("base64url")]);
});

it("preserves vCard 4 and vCard 3 cards on converting servers and creates vCard 3 in 3-only books", async () => {
  const dualHref = dav.addBook("dual", "Dual", [
    [
      "v4.vcf",
      [
        "BEGIN:VCARD", "VERSION:4.0", "UID:u-v4", "FN:Acme V4", "KIND:org",
        "ANNIVERSARY:--0621", "NOTE:old", "X-CUSTOM-V4:keep", "END:VCARD", "",
      ].join("\r\n"),
    ],
    [
      "v3.vcf",
      [
        "BEGIN:VCARD", "VERSION:3.0", "PRODID:-//Apple Inc.//macOS//EN", "UID:u-v3",
        "FN:Apple V3", "X-ABShowAs:COMPANY", "PHOTO;ENCODING=b;TYPE=PNG:QUJD", "NOTE:old", "END:VCARD", "",
      ].join("\r\n"),
    ],
  ]);
  const v3OnlyHref = dav.addBook("v3only", "V3 Only");

  const realHandle = dav.handle.bind(dav);
  dav.handle = (method, url, headers, body) => {
    const path = decodeURIComponent(new URL(url).pathname);
    if (method === "PUT" && path.startsWith(v3OnlyHref) && /VERSION:4\.0/i.test(body)) {
      return new Response("vCard 3.0 only", { status: 415 });
    }
    const res = realHandle(method, url, headers, body);
    if (method === "PROPFIND" && path === HOME) {
      return new Response(
        `<?xml version="1.0"?><D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav" xmlns:CS="http://calendarserver.org/ns/">` +
          `<D:response><D:href>${HOME}</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>` +
          `<D:response><D:href>${dualHref}</D:href><D:propstat><D:prop><D:resourcetype><D:collection/><C:addressbook/></D:resourcetype><D:displayname>Dual</D:displayname>` +
          `<C:supported-address-data><C:address-data-type content-type="text/vcard" version="3.0"/><C:address-data-type content-type="text/vcard" version="4.0"/></C:supported-address-data>` +
          `<CS:getctag>"d1"</CS:getctag></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>` +
          `<D:response><D:href>${v3OnlyHref}</D:href><D:propstat><D:prop><D:resourcetype><D:collection/><C:addressbook/></D:resourcetype><D:displayname>V3 Only</D:displayname>` +
          `<C:supported-address-data><C:address-data-type content-type="text/vcard" version="3.0"/></C:supported-address-data>` +
          `<CS:getctag>"v3"</CS:getctag></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>` +
        `</D:multistatus>`,
        { status: 207, headers: { "content-type": "application/xml" } },
      );
    }
    if (method === "REPORT" && path === dualHref) {
      const wantsV4 = /<[^>]*address-data\b[^>]*version=["']4\.0["']/i.test(body);
      const book = dav.books.get(dualHref)!;
      const hrefs = Array.from(body.matchAll(/<D:href>([^<]+)<\/D:href>/g)).map((m) => m[1]!);
      let out = "";
      for (const h of hrefs) {
        const r = book.resources.get(h);
        if (!r) continue;
        let data = r.data;
        const isV4 = /VERSION:4\.0/i.test(data);
        // Simulate SabreDAV/Baikal on-the-fly conversion when requested version differs from stored version.
        if (!wantsV4 && isV4) {
          data = [
            "BEGIN:VCARD", "VERSION:3.0", "PRODID:-//Sabre//Sabre VObject 4.5.6//EN", "UID:u-v4", "FN:Acme V4",
            "X-ABSHOWAS:COMPANY", "X-ANNIVERSARY;X-APPLE-OMIT-YEAR=1604:1604-06-21", "NOTE:old", "X-CUSTOM-V4:keep", "END:VCARD", "",
          ].join("\r\n");
        } else if (wantsV4 && !isV4) {
          data = [
            "BEGIN:VCARD", "VERSION:4.0", "PRODID:-//Sabre//Sabre VObject 4.5.6//EN", "UID:u-v3", "FN:Apple V3",
            "KIND:ORG", "PHOTO;VALUE=URI:data:image/png;base64\\,QUJD", "NOTE:old", "END:VCARD", "",
          ].join("\r\n");
        }
        out += `<D:response><D:href>${h}</D:href><D:propstat><D:prop><D:getetag>${r.etag}</D:getetag><C:address-data>${data.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</C:address-data></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
      }
      return new Response(`<?xml version="1.0"?><D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav">${out}</D:multistatus>`, { status: 207 });
    }
    return res;
  };

  const v4Id = Buffer.from(`${dualHref}\n${dualHref}v4.vcf`, "utf8").toString("base64url");
  const v3Id = Buffer.from(`${dualHref}\n${dualHref}v3.vcf`, "utf8").toString("base64url");
  const v3BookId = Buffer.from(v3OnlyHref, "utf8").toString("base64url");

  // 1. Reading v4 from converting server preserves vCard 4 anniversary and kind.
  const got = await contactCardGet({ accountId: "7", ids: [v4Id] }, ctx);
  expect(got.list[0]).toMatchObject({ kind: "org", anniversaries: { w1: { kind: "wedding", date: { month: 6, day: 21 } } } });

  // 2. Editing a note on the v4 card keeps VERSION:4.0, ANNIVERSARY:--0621 and X-CUSTOM-V4.
  const u4 = await contactCardSet({ accountId: "7", update: { [v4Id]: { notes: { n1: { note: "new4" } } } } }, ctx);
  expect(u4.notUpdated).toBeNull();
  const storedV4 = dav.books.get(dualHref)!.resources.get(`${dualHref}v4.vcf`)!.data;
  expect(storedV4).toContain("VERSION:4.0");
  expect(storedV4).toContain("ANNIVERSARY:--0621");
  expect(storedV4).toContain("X-CUSTOM-V4:keep");

  // 3. Editing a note on the stored v3 card in the same dual book keeps VERSION:3.0 and Apple v3 properties.
  const u3 = await contactCardSet({ accountId: "7", update: { [v3Id]: { notes: { n1: { note: "new3" } } } } }, ctx);
  expect(u3.notUpdated).toBeNull();
  const storedV3 = dav.books.get(dualHref)!.resources.get(`${dualHref}v3.vcf`)!.data;
  expect(storedV3).toContain("VERSION:3.0");
  expect(storedV3).toContain("X-ABShowAs:COMPANY");
  expect(storedV3).toContain("PHOTO;ENCODING=b;TYPE=PNG:QUJD");

  // 4. Creating a new contact in a vCard 3.0-only book writes VERSION:3.0 and succeeds.
  const created = await contactCardSet(
    {
      accountId: "7",
      create: {
        c1: {
          addressBookIds: { [v3BookId]: true },
          kind: "group",
          name: { full: "Team" },
          members: { "urn:uuid:m1": true },
          media: { m1: { kind: "photo", uri: "data:image/png;base64,QUJD" } },
        },
      },
    },
    ctx,
  );
  expect(created.notCreated).toBeNull();
  const createdVcf = Array.from(dav.books.get(v3OnlyHref)!.resources.values())[0]!.data;
  expect(createdVcf).toContain("VERSION:3.0");
  expect(createdVcf).toContain("X-ADDRESSBOOKSERVER-KIND:group");
  expect(createdVcf).toContain("PHOTO;ENCODING=b;TYPE=PNG:QUJD");
});

it("keeps Sabre-created vCard 3.0 and 4.0 cards intact when ETag is an MD5 hash and content-type carries parameters", async () => {
  const md5 = (s: string) => `"${createHash("md5").update(s, "utf8").digest("hex")}"`;
  const v3Stored = [
    "BEGIN:VCARD", "VERSION:3.0", "PRODID:-//Sabre//Sabre VObject 4.5.6//EN", "UID:u-sabre-v3",
    "FN:Nextcloud V3", "X-ABShowAs:COMPANY", "PHOTO;ENCODING=b;TYPE=PNG:QUJD", "NOTE:old", "END:VCARD", "",
  ].join("\r\n");
  const v4Stored = [
    "BEGIN:VCARD", "VERSION:4.0", "PRODID:-//Sabre//Sabre VObject 4.5.6//EN", "UID:u-sabre-v4",
    "FN:Nextcloud V4", "KIND:org", "ANNIVERSARY:--0621", "NOTE:old", "END:VCARD", "",
  ].join("\r\n");
  const dualHref = dav.addBook("sabre-dual", "Sabre Dual", [
    ["v3.vcf", v3Stored],
    ["v4.vcf", v4Stored],
  ]);
  const book = dav.books.get(dualHref)!;
  book.resources.get(`${dualHref}v3.vcf`)!.etag = md5(v3Stored);
  book.resources.get(`${dualHref}v4.vcf`)!.etag = md5(v4Stored);

  const realHandle = dav.handle.bind(dav);
  dav.handle = (method, url, headers, body) => {
    const path = decodeURIComponent(new URL(url).pathname);
    const res = realHandle(method, url, headers, body);
    if (method === "PROPFIND" && path === HOME) {
      return new Response(
        `<?xml version="1.0"?><D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav" xmlns:CS="http://calendarserver.org/ns/">` +
          `<D:response><D:href>${HOME}</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>` +
          `<D:response><D:href>${dualHref}</D:href><D:propstat><D:prop><D:resourcetype><D:collection/><C:addressbook/></D:resourcetype><D:displayname>Sabre Dual</D:displayname>` +
          `<C:supported-address-data><C:address-data-type content-type="text/vcard; charset=utf-8" version="3.0"/><C:address-data-type content-type="text/vcard; charset=utf-8" version="4.0"/></C:supported-address-data>` +
          `<CS:getctag>"s1"</CS:getctag></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>` +
        `</D:multistatus>`,
        { status: 207, headers: { "content-type": "application/xml" } },
      );
    }
    if (method === "REPORT" && path === dualHref) {
      const wantsV4 = /<[^>]*address-data\b[^>]*version=["']4\.0["']/i.test(body);
      const hrefs = Array.from(body.matchAll(/<D:href>([^<]+)<\/D:href>/g)).map((m) => m[1]!);
      let out = "";
      for (const h of hrefs) {
        const r = book.resources.get(h);
        if (!r) continue;
        let data = r.data;
        const isV4 = /VERSION:4\.0/i.test(data);
        if (!wantsV4 && isV4) {
          data = [
            "BEGIN:VCARD", "VERSION:3.0", "PRODID:-//Sabre//Sabre VObject 4.5.6//EN", "UID:u-sabre-v4", "FN:Nextcloud V4",
            "X-ABSHOWAS:COMPANY", "X-ANNIVERSARY;X-APPLE-OMIT-YEAR=1604:1604-06-21", "NOTE:old", "END:VCARD", "",
          ].join("\r\n");
        } else if (wantsV4 && !isV4) {
          data = [
            "BEGIN:VCARD", "VERSION:4.0", "PRODID:-//Sabre//Sabre VObject 4.5.6//EN", "UID:u-sabre-v3", "FN:Nextcloud V3",
            "KIND:ORG", "PHOTO;VALUE=URI:data:image/png;base64\\,QUJD", "NOTE:old", "END:VCARD", "",
          ].join("\r\n");
        }
        out += `<D:response><D:href>${h}</D:href><D:propstat><D:prop><D:getetag>${r.etag}</D:getetag><C:address-data>${data.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</C:address-data></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
      }
      return new Response(`<?xml version="1.0"?><D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav">${out}</D:multistatus>`, { status: 207 });
    }
    return res;
  };

  const v3Id = Buffer.from(`${dualHref}\n${dualHref}v3.vcf`, "utf8").toString("base64url");
  const v4Id = Buffer.from(`${dualHref}\n${dualHref}v4.vcf`, "utf8").toString("base64url");

  const u3 = await contactCardSet({ accountId: "7", update: { [v3Id]: { notes: { n1: { note: "new3" } } } } }, ctx);
  expect(u3.notUpdated).toBeNull();
  const afterV3 = book.resources.get(`${dualHref}v3.vcf`)!.data;
  expect(afterV3).toContain("VERSION:3.0");
  expect(afterV3).toContain("X-ABShowAs:COMPANY");
  expect(afterV3).toContain("PHOTO;ENCODING=b;TYPE=PNG:QUJD");

  const reportsBefore = dav.calls.filter((c) => c.method === "REPORT").length;
  const u4 = await contactCardSet({ accountId: "7", update: { [v4Id]: { notes: { n1: { note: "new4" } } } } }, ctx);
  expect(u4.notUpdated).toBeNull();
  const afterV4 = book.resources.get(`${dualHref}v4.vcf`)!.data;
  expect(afterV4).toContain("VERSION:4.0");
  expect(afterV4).toContain("ANNIVERSARY:--0621");
  // Exact MD5 ETag match proves v4 body is unconverted: only one REPORT needed.
  expect(dav.calls.filter((c) => c.method === "REPORT").length).toBe(reportsBefore + 1);
});

it("reports re-keyed emails when a client sends existing keys in swapped order", async () => {
  const twoEmails = ALICE.replace("EMAIL;TYPE=work:alice@example.test", "EMAIL:first@example.test\r\nEMAIL:second@example.test");
  dav.addBook("personal", "Personal", [["alice.vcf", twoEmails]]);
  const [id] = (await ids()).cardIds;
  const res = await contactCardSet(
    {
      accountId: "7",
      update: {
        [id!]: {
          emails: {
            e2: { address: "second@example.test" },
            e1: { address: "first@example.test" },
          },
        },
      },
    },
    ctx,
  );
  expect(res.notUpdated).toBeNull();
  expect(res.updated?.[id!]).toMatchObject({
    emails: {
      e1: { address: "second@example.test" },
      e2: { address: "first@example.test" },
    },
  });
});

it("reports serverFail and refreshes newState after a dropped ContactCard/set write", async () => {
  const href = dav.addBook("personal", "Personal", [["alice.vcf", ALICE]]);
  const [id] = (await ids()).cardIds;
  const realHandle = dav.handle.bind(dav);
  let dropCreate = true;
  let dropUpdate = true;
  dav.handle = (method, url, headers, body) => {
    const res = realHandle(method, url, headers, body);
    if (method === "PUT" && dropCreate && !url.endsWith("alice.vcf")) {
      dropCreate = false;
      throw new TypeError("fetch failed");
    }
    if (method === "PUT" && dropUpdate && url.endsWith("alice.vcf")) {
      dropUpdate = false;
      throw new TypeError("fetch failed");
    }
    return res;
  };
  const created = await contactCardSet({ accountId: "7", create: { c: { name: { full: "Bob" } } } }, ctx);
  expect(created.notCreated?.c?.type).toBe("serverFail");
  expect(created.newState).not.toBe(created.oldState);

  const updated = await contactCardSet({ accountId: "7", update: { [id!]: { "name/full": "Alice Two" } } }, ctx);
  expect(updated.notUpdated?.[id!]?.type).toBe("serverFail");
  expect(updated.newState).not.toBe(updated.oldState);
  expect(dav.books.get(href)!.resources.size).toBe(2);
});

it("reports cannotCalculateChanges when a CardDAV server omits ctag, sync-token and card etags", async () => {
  const href = dav.addBook("untagged", "Untagged", [["alice.vcf", ALICE]]);
  dav.books.get(href)!.bare = true;
  dav.books.get(href)!.resources.get(`${href}alice.vcf`)!.etag = "";
  const first = await addressBookGet({ accountId: "7", ids: null }, ctx);
  await expect(contactCardChanges({ accountId: "7", sinceState: first.state }, ctx)).rejects.toMatchObject({
    type: "cannotCalculateChanges",
  });
  await expect(addressBookChanges({ accountId: "7", sinceState: first.state }, ctx)).rejects.toMatchObject({
    type: "cannotCalculateChanges",
  });
});
