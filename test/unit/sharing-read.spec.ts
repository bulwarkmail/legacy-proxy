// Who a calendar or an address book is shared with, read from a server that
// shares the way ownCloud and Nextcloud do. The server is on globalThis.fetch.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetCardDavCaches } from "../../src/carddav/client.js";
import { resetCalDavCaches } from "../../src/caldav/client.js";
import { resetDavFeatures } from "../../src/carddav/features.js";
import { calendarGet, calendarSet, type CalendarCtx } from "../../src/jmap/methods/calendars.js";
import { addressBookGet, addressBookSet } from "../../src/jmap/methods/contacts.js";
import { principalId } from "../../src/sharing/owncloud.js";
import type { AccountRow } from "../../src/state/store.js";
import type { ProviderConfig, Sharing } from "../../src/util/config.js";

const creds = { mech: "PLAIN" as const, username: "alice", password: "pw" };
const account = { id: 7, username: "alice@cloud.example" } as AccountRow;
const NEXTCLOUD = "1, 3, access-control, oc-resource-sharing, calendar-access, nc-calendar-search";
const OWNCLOUD = "1, 3, access-control, oc-resource-sharing, calendar-access";

const provider = (sharing?: Sharing): ProviderConfig =>
  ({
    imap: { host: "imap.test", port: 993 },
    smtp: { host: "smtp.test", port: 465 },
    sieve: null,
    carddav: { host: "cloud.example", port: 443, secure: true, basePath: "/remote.php/dav/", ...(sharing ? { sharing } : {}) },
    caldav: { host: "cloud.example", port: 443, secure: true, basePath: "/remote.php/dav/", ...(sharing ? { sharing } : {}) },
    auth: { mech: ["PLAIN"] },
  }) as unknown as ProviderConfig;
const ctx = (p = provider()) => ({ account, provider: p, creds }) as unknown as CalendarCtx;

const sharee = (href: string, access: "read" | "read-write") =>
  `<oc:user><d:href>${href}</d:href><oc:common-name>x</oc:common-name><oc:invite-accepted/><oc:access><oc:${access}/></oc:access></oc:user>`;
const ALICE = "/remote.php/dav/principals/users/alice/";
/** What the server does; back to this before each test. */
const usual = {
  dav: NEXTCLOUD,
  /** The sharees of alice's own calendar and of her own book. */
  invite: sharee("principal:principals/users/bob", "read-write") + sharee("principal:principals/groups/Staff%20Team", "read") + sharee("principal:principals/groups/a%2Bb", "read"),
};
const server = { ...usual };

const NS = `xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav" xmlns:card="urn:ietf:params:xml:ns:carddav" xmlns:cs="http://calendarserver.org/ns/" xmlns:oc="http://owncloud.org/ns"`;
const response = (href: string, props: string, missing = "") =>
  `<d:response><d:href>${href}</d:href><d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>` +
  (missing ? `<d:propstat><d:prop>${missing}</d:prop><d:status>HTTP/1.1 404 Not Found</d:status></d:propstat>` : "") +
  `</d:response>`;
const collection = (kind: "cal:calendar" | "card:addressbook", href: string, owner: string, invite: string | null, ctag: string) =>
  response(
    href,
    `<d:resourcetype><d:collection/><${kind}/></d:resourcetype><d:displayname>x</d:displayname><cs:getctag>${ctag}</cs:getctag>` +
      `<cal:supported-calendar-component-set><cal:comp name="VEVENT"/></cal:supported-calendar-component-set>` +
      `<d:current-user-privilege-set><d:privilege><d:write-content/></d:privilege><d:privilege><d:write-acl/></d:privilege></d:current-user-privilege-set>` +
      `<d:owner><d:href>${owner}</d:href></d:owner>` +
      (invite === null ? "" : `<oc:invite>${invite}</oc:invite>`),
    invite === null ? "<oc:invite/>" : "",
  );

async function dav(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
  const { pathname } = new URL(String(input));
  const body = String(init.body ?? "");
  const xml = (inner: string) => new Response(`<?xml version="1.0"?><d:multistatus ${NS}>${inner}</d:multistatus>`, { status: 207, headers: { DAV: server.dav } });
  if (init.method !== "PROPFIND") return new Response(null, { status: 207, headers: { DAV: server.dav } });
  if (body.includes("current-user-principal")) return xml(response(pathname, `<d:current-user-principal><d:href>${ALICE}</d:href></d:current-user-principal>`));
  if (body.includes("home-set")) {
    return xml(response(pathname, `<cal:calendar-home-set><d:href>/remote.php/dav/calendars/alice/</d:href></cal:calendar-home-set><card:addressbook-home-set><d:href>/remote.php/dav/addressbooks/users/alice/</d:href></card:addressbook-home-set>`));
  }
  if (pathname === "/remote.php/dav/calendars/alice/") {
    return xml(
      response(pathname, `<d:resourcetype><d:collection/></d:resourcetype>`, "<oc:invite/>") +
        collection("cal:calendar", "/remote.php/dav/calendars/alice/personal/", ALICE, server.invite, "c1") +
        collection("cal:calendar", "/remote.php/dav/calendars/alice/private/", ALICE, "", "c2") +
        // Someone else's, which ownCloud lists the sharees of as well.
        collection("cal:calendar", "/remote.php/dav/calendars/alice/team_shared_by_carol/", "/remote.php/dav/principals/users/carol/", sharee("principal:principals/users/alice", "read"), "c3"),
    );
  }
  if (pathname === "/remote.php/dav/addressbooks/users/alice/") {
    return xml(collection("card:addressbook", "/remote.php/dav/addressbooks/users/alice/contacts/", ALICE, server.invite, "b1") + collection("card:addressbook", "/remote.php/dav/addressbooks/users/alice/other/", ALICE, null, "b2"));
  }
  return new Response(null, { status: 404 });
}

beforeEach(() => {
  Object.assign(server, usual);
  resetDavFeatures();
  resetCardDavCaches();
  resetCalDavCaches();
  vi.stubGlobal("fetch", dav);
});
afterEach(() => vi.unstubAllGlobals());

const ID = { bob: principalId("principals/users/bob"), team: principalId("principals/groups/Staff Team"), ab: principalId("principals/groups/a+b") };
const READ = { mayReadFreeBusy: true, mayReadItems: true, mayWriteAll: false, mayWriteOwn: false, mayUpdatePrivate: false, mayRSVP: false, mayAdmin: false, mayShare: false, mayDelete: false };
const WRITE = { ...READ, mayWriteAll: true, mayWriteOwn: true, mayUpdatePrivate: true, mayRSVP: true };
const calendars = async (p = provider()) => (await calendarGet({ accountId: "7" }, ctx(p))).list.map((c) => c.shareWith);
const books = async (p = provider()) => (await addressBookGet({ accountId: "7", ids: null }, ctx(p))).list.map((b) => b.shareWith);

describe("who a collection is shared with", () => {
  it("is read for the user's own calendars and books, by Principal id", async () => {
    expect(await calendars()).toEqual([{ [ID.bob]: WRITE, [ID.team]: READ, [ID.ab]: READ }, null, null]);
    expect(await books()).toEqual([
      { [ID.bob]: { mayRead: true, mayWrite: true, mayShare: false, mayDelete: false }, [ID.team]: { mayRead: true, mayWrite: false, mayShare: false, mayDelete: false }, [ID.ab]: { mayRead: true, mayWrite: false, mayShare: false, mayDelete: false } },
      null,
    ]);
  });

  it("takes the name of a group as ownCloud writes it, which is as it is", async () => {
    server.dav = OWNCLOUD;
    server.invite = sharee("principal:principals/groups/a+b", "read") + sharee("principal:principals/groups/Staff Team", "read-write");
    expect(await calendars()).toEqual([{ [ID.ab]: READ, [ID.team]: WRITE }, null, null]);
  });

  it("leaves out what is no principal of the server", async () => {
    server.invite =
      sharee("mailto:eve@elsewhere.test", "read") + sharee("principal:principals/remote-users/x", "read") + sharee("principal:principals/groups/%E0%A4%A", "read") + sharee("principal:principals/users/a/b", "read") + sharee("principal:principals/users/bob", "read");
    expect(await calendars()).toEqual([{ [ID.bob]: READ }, null, null]);
  });

  it("is not read on a server that doesn't share, whatever it lists", async () => {
    server.dav = "1, 3, access-control, calendar-access, resource-sharing";
    expect(await calendars()).toEqual([null, null, null]);
    expect(await books()).toEqual([null, null]);
    server.dav = NEXTCLOUD;
    resetCalDavCaches();
    expect(await calendars(provider("off"))).toEqual([null, null, null]);
    expect((await calendars(provider("owncloud")))[0]).not.toBeNull();
  });

  it("changes the state when it changes", async () => {
    const before = [(await calendarGet({ accountId: "7" }, ctx())).state, (await addressBookGet({ accountId: "7", ids: null }, ctx())).state];
    server.invite = sharee("principal:principals/users/bob", "read");
    resetCalDavCaches();
    resetCardDavCaches();
    const after = [(await calendarGet({ accountId: "7" }, ctx())).state, (await addressBookGet({ accountId: "7", ids: null }, ctx())).state];
    expect(after[0]).not.toBe(before[0]);
    expect(after[1]).not.toBe(before[1]);
  });

  it("may be sent back as it is, and not changed", async () => {
    const [cal] = (await calendarGet({ accountId: "7" }, ctx())).list;
    const calSet = async (shareWith: unknown) => calendarSet({ accountId: "7", update: { [cal!.id]: { name: "x", shareWith } } }, ctx());
    expect((await calSet(cal!.shareWith)).notUpdated ?? null).toBeNull();
    expect((await calSet({ [ID.bob]: READ })).notUpdated).toMatchObject({ [cal!.id]: { type: "invalidProperties", properties: ["shareWith"] } });
    expect((await calSet(null)).notUpdated).toMatchObject({ [cal!.id]: { type: "invalidProperties" } });

    const [book] = (await addressBookGet({ accountId: "7", ids: null }, ctx())).list;
    const bookSet = async (shareWith: unknown) => addressBookSet({ accountId: "7", update: { [book!.id]: { name: "x", shareWith } } } as never, ctx() as never);
    expect((await bookSet(book!.shareWith)).notUpdated ?? null).toBeNull();
    expect((await bookSet(null)).notUpdated).toMatchObject({ [book!.id]: { type: "invalidProperties", properties: ["shareWith"] } });
  });
});
