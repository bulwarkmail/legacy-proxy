import { describe, expect, it } from "vitest";
import {
  splitResponses,
  extractHref,
  textOf,
  hasResourceType,
  pickHref,
  splitProp,
  currentUserPrivileges,
  canWriteContent,
  leafName,
} from "../../src/carddav/client.js";
import { unmanagedLines } from "../../src/carddav/vcard.js";

const MULTISTATUS = `<?xml version="1.0" encoding="utf-8"?>
<D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav" xmlns:CS="http://calendarserver.org/ns/">
  <D:response>
    <D:href>/dav/addressbook/user@x.io/personal/</D:href>
    <D:propstat>
      <D:prop>
        <D:resourcetype><D:collection/><C:addressbook/></D:resourcetype>
        <D:displayname>Personal</D:displayname>
        <C:addressbook-description>My contacts</C:addressbook-description>
        <CS:getctag>"abc-123"</CS:getctag>
      </D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>
  <D:response>
    <D:href>/dav/addressbook/user@x.io/personal/card-1.vcf</D:href>
    <D:propstat>
      <D:prop>
        <D:resourcetype/>
        <D:getetag>"etag-card-1"</D:getetag>
      </D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>
</D:multistatus>`;

describe("CardDAV XML helpers", () => {
  it("splits multistatus into per-response chunks", () => {
    const chunks = splitResponses(MULTISTATUS);
    expect(chunks).toHaveLength(2);
  });

  it("extracts <href> values, decoded", () => {
    const chunks = splitResponses(MULTISTATUS);
    expect(extractHref(chunks[0]!)).toBe("/dav/addressbook/user@x.io/personal/");
    expect(extractHref(chunks[1]!)).toBe("/dav/addressbook/user@x.io/personal/card-1.vcf");
  });

  it("reads element text with textOf", () => {
    const chunks = splitResponses(MULTISTATUS);
    expect(textOf(chunks[0]!, "displayname")).toBe("Personal");
    expect(textOf(chunks[0]!, "addressbook-description")).toBe("My contacts");
    expect(textOf(chunks[0]!, "getctag")).toBe('"abc-123"');
    expect(textOf(chunks[1]!, "getetag")).toBe('"etag-card-1"');
  });

  it("detects an addressbook resourcetype", () => {
    const chunks = splitResponses(MULTISTATUS);
    expect(hasResourceType(chunks[0]!, "addressbook")).toBe(true);
    expect(hasResourceType(chunks[1]!, "addressbook")).toBe(false);
  });

  it("picks an href out of a wrapper element", () => {
    const xml = `<x:multistatus xmlns:x="DAV:"><x:response><x:propstat><x:prop>
      <x:current-user-principal><x:href>/principals/user@x.io/</x:href></x:current-user-principal>
    </x:prop></x:propstat></x:response></x:multistatus>`;
    expect(pickHref(xml, "current-user-principal")).toBe("/principals/user@x.io/");
  });

  it("splits property specs into namespace + local name", () => {
    // "DAV:resourcetype" used to be emitted as <D:DAV:resourcetype/>, which
    // Radicale rejects as malformed XML (issue #3).
    expect(splitProp("DAV:resourcetype")).toEqual(["DAV:", "resourcetype"]);
    expect(splitProp("resourcetype")).toEqual(["DAV:", "resourcetype"]);
    expect(splitProp("urn:ietf:params:xml:ns:carddav addressbook-home-set")).toEqual([
      "urn:ietf:params:xml:ns:carddav",
      "addressbook-home-set",
    ]);
    expect(splitProp("http://calendarserver.org/ns/ getctag")).toEqual(["http://calendarserver.org/ns/", "getctag"]);
  });

  it("names a collection by its folder, also when that is no valid encoding", () => {
    expect(leafName("/dav/u/My%20cards/")).toBe("My cards");
    expect(leafName("/dav/u/100%-synced/")).toBe("100%-synced");
  });

  it("decodes XML entities and CDATA in element text", () => {
    const xml = `<x:r xmlns:x="DAV:"><x:href>/a/b%20c</x:href><x:n>A &amp; B</x:n><x:m><![CDATA[raw <bytes>]]></x:m></x:r>`;
    expect(textOf(xml, "n")).toBe("A & B");
    expect(textOf(xml, "m")).toBe("raw <bytes>");
  });

  it("takes CDATA as it is and decodes each reference outside it once", () => {
    const xml = `<x:r xmlns:x="DAV:">` +
      `<x:a><![CDATA[a &amp;lt; b &lt;tag&gt; &#x41;]]></x:a>` +
      `<x:b>&amp;lt; &#38;lt; &#x41;&#66;</x:b>` +
      `<x:c>A &amp; <![CDATA[&amp;]]> B</x:c>` +
      `<x:href>/a/&amp;amp;.vcf</x:href></x:r>`;
    expect(textOf(xml, "a")).toBe("a &amp;lt; b &lt;tag&gt; &#x41;");
    expect(textOf(xml, "b")).toBe("&lt; &lt; AB");
    expect(textOf(xml, "c")).toBe("A & &amp; B");
    expect(extractHref(xml)).toBe("/a/&amp;.vcf");
  });

  it("leaves a character reference that names no character as written", () => {
    const xml = `<x:r xmlns:x="DAV:"><x:a>x &#x110000; &#1114112; &#xD800; &#0; &#99999999999999999999; y</x:a></x:r>`;
    expect(textOf(xml, "a")).toBe("x &#x110000; &#1114112; &#xD800; &#0; &#99999999999999999999; y");
  });
});

describe("current-user-privilege-set", () => {
  // Sabre (Nextcloud) for the birthday calendar: readable, renamable, no
  // write-content.
  const READ_ONLY = `<d:response><d:href>/remote.php/dav/calendars/u/contact_birthdays/</d:href><d:propstat><d:prop>
    <d:current-user-privilege-set>
      <d:privilege><d:read/></d:privilege>
      <d:privilege><cal:read-free-busy/></d:privilege>
      <d:privilege><d:write-properties/></d:privilege>
    </d:current-user-privilege-set>
  </d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
  // Radicale for a writable collection: no bind.
  const RADICALE = `<D:response><D:href>/u/calendar/</D:href><D:propstat><D:prop>
    <D:current-user-privilege-set><D:privilege><D:read /></D:privilege><D:privilege><D:all /></D:privilege>
    <D:privilege><D:write /></D:privilege><D:privilege><D:write-properties /></D:privilege>
    <D:privilege><D:write-content /></D:privilege></D:current-user-privilege-set>
  </D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
  const NOT_FOUND = `<D:response><D:href>/u/calendar/</D:href><D:propstat><D:prop>
    <D:current-user-privilege-set/>
  </D:prop><D:status>HTTP/1.1 404 Not Found</D:status></D:propstat></D:response>`;

  it("lists the privileges by local name, whatever the prefix", () => {
    expect(currentUserPrivileges(READ_ONLY)).toEqual(["read", "read-free-busy", "write-properties"]);
    expect(currentUserPrivileges(RADICALE)).toEqual(["read", "all", "write", "write-properties", "write-content"]);
  });

  it("is null when the property is absent or answered 404", () => {
    expect(currentUserPrivileges(MULTISTATUS)).toBeNull();
    expect(currentUserPrivileges(NOT_FOUND)).toBeNull();
  });

  it("allows writing on write-content, write or all, and when nothing is known", () => {
    expect(canWriteContent(currentUserPrivileges(READ_ONLY))).toBe(false);
    expect(canWriteContent(currentUserPrivileges(RADICALE))).toBe(true);
    expect(canWriteContent(["read", "write-content"])).toBe(true);
    expect(canWriteContent(["read", "write"])).toBe(true);
    expect(canWriteContent(["all"])).toBe(true);
    expect(canWriteContent(null)).toBe(true);
  });
});

describe("answers full of tags that are never closed", () => {
  it.each(["<response>", "<response ", "<href>", "<sync-token>", "<privilege", "<resourcetype>", "<![CDATA["])("reads %s repeated without a pause", (tag) => {
    const xml = tag.repeat(200_000);
    const start = performance.now();
    expect(splitResponses(xml)).toEqual([]);
    expect(extractHref(xml)).toBeNull();
    expect(textOf(xml, "sync-token")).toBeNull();
    expect(pickHref(xml, "current-user-principal")).toBeNull();
    expect(hasResourceType(xml, "addressbook")).toBe(false);
    expect(currentUserPrivileges(`<p:current-user-privilege-set>${xml}</p:current-user-privilege-set>`)).toBeNull();
    expect(textOf(`<displayname>${xml}</displayname>`, "displayname")).toBe(tag === "<![CDATA[" ? xml : xml.trim());
    expect(performance.now() - start).toBeLessThan(2000);
  });

  it("reads privileges, paths and contact lines that never end as they should without a pause", () => {
    const start = performance.now();
    for (const [tag, end] of [["<privilege ", ">"], ["<privilege>", ""], ["<privilege><", ">"]]) {
      expect(currentUserPrivileges(`<current-user-privilege-set>${tag!.repeat(200_000)}${end}</current-user-privilege-set>`)).toBeNull();
    }
    expect(leafName("/".repeat(500_000) + "a")).toBe("a");
    expect(unmanagedLines(`BEGIN:VCARD\r\nX-A:${" ".repeat(500_000)}b\r\nEND:VCARD`)).toHaveLength(1);
    expect(performance.now() - start).toBeLessThan(2000);
  });

  it("passes over an unclosed element to an empty one, and over an empty one to one with an address", () => {
    expect(textOf("<a><b>x<b/>", "b")).toBe("");
    expect(pickHref("<c-h/><c-h>\n </c-h><c-h><href>/x/</href></c-h>", "c-h")).toBe("/x/");
  });
});
