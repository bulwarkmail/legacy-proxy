// Who a calendar or an address book can be shared with, on a server that
// shares the way ownCloud and Nextcloud do. The server is on globalThis.fetch.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Buffer } from "node:buffer";
import { CardDavClient, davOptions, resetCardDavCaches } from "../../src/carddav/client.js";
import { CalDavClient, resetCalDavCaches } from "../../src/caldav/client.js";
import { resetDavFeatures } from "../../src/carddav/features.js";
import { KNOWN_CAPABILITIES, PRINCIPALS_CAPABILITY } from "../../src/jmap/capabilities.js";
import {
  principalChanges, principalGet, principalQuery, principalSet, resetPrincipalCache, shareNotificationChanges, shareNotificationGet, shareNotificationQuery, shareNotificationQueryChanges, shareNotificationSet,
} from "../../src/jmap/methods/principals.js";
import { buildSession } from "../../src/jmap/session.js";
import {
  forgetSharing, parsePrincipals, parseSharees, principalId, principalTransport, principalUriFromHref, principalUriOf, sharesKnown,
} from "../../src/sharing/owncloud.js";
import type { AccountRow } from "../../src/state/store.js";
import type { AppConfig, ProviderConfig, Sharing } from "../../src/util/config.js";
import { log } from "../../src/util/log.js";

const creds = { mech: "PLAIN" as const, username: "alice", password: "pw" };
const account = { id: 7, username: "alice@cloud.example" } as AccountRow;
const NEXTCLOUD = "1, 3, extended-mkcol, access-control, oc-resource-sharing, calendar-access, calendar-auto-schedule";
const BAIKAL = "1, 3, extended-mkcol, access-control, calendar-access, resource-sharing, calendarserver-sharing, addressbook";

const provider = (cal?: Sharing, card?: Sharing): ProviderConfig =>
  ({
    imap: { host: "imap.test", port: 993 },
    smtp: { host: "smtp.test", port: 465 },
    sieve: null,
    carddav: { host: "cloud.example", port: 443, secure: true, basePath: "/remote.php/dav/", ...(card ? { sharing: card } : {}) },
    caldav: { host: "cloud.example", port: 443, secure: true, basePath: "/remote.php/dav/", ...(cal ? { sharing: cal } : {}) },
    auth: { mech: ["PLAIN"] },
  }) as unknown as ProviderConfig;

interface FakeSharee {
  label: string;
  value: { shareWith: string };
  shareWithDisplayNameUnique?: string;
}
/** What the server does; back to this before each test. */
const usual = {
  /** The DAV header of every answer; null for none. */
  dav: NEXTCLOUD as string | null,
  down: false,
  /** Users and groups in one page of the sharee search. */
  perPage: 200,
  users: [
    { label: "Bob Marley", value: { shareWith: "bob" }, shareWithDisplayNameUnique: "bob@cloud.example" },
    { label: "Carol", value: { shareWith: "carol" }, shareWithDisplayNameUnique: "carol" },
  ] as FakeSharee[],
  groups: [{ label: "Staff", value: { shareWith: "staff" } }] as FakeSharee[],
};
const server = { ...usual };
let asked: { method: string; path: string; headers: Record<string, string>; body: string }[] = [];

const multistatus = (href: string, props: string) =>
  `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:s="http://sabredav.org/ns" xmlns:cal="urn:ietf:params:xml:ns:caldav" xmlns:card="urn:ietf:params:xml:ns:carddav">` +
  `<d:response><d:href>${href}</d:href><d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`;

async function dav(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
  const url = new URL(String(input));
  const method = init.method ?? "GET";
  const headers = Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
  asked.push({ method, path: url.pathname + url.search, headers, body: String(init.body ?? "") });
  if (server.down) throw new TypeError("fetch failed");
  const says: Record<string, string> = server.dav === null ? {} : { DAV: server.dav };
  const xml = (body: string) => new Response(body, { status: 207, headers: { "Content-Type": "application/xml", ...says } });
  const body = String(init.body ?? "");
  if (method === "OPTIONS") return new Response(null, { status: 200, headers: says });
  if (method === "GET" && url.pathname === "/ocs/v2.php/apps/files_sharing/api/v1/sharees") {
    const search = (url.searchParams.get("search") ?? "").toLowerCase();
    const page = Number(url.searchParams.get("page") ?? 1);
    const per = Math.min(Number(url.searchParams.get("perPage")), server.perPage);
    const match = (list: FakeSharee[]) => list.filter((s) => s.label.toLowerCase().includes(search));
    const slice = (list: FakeSharee[]) => match(list).slice((page - 1) * per, page * per);
    const more = match(server.users).length > page * per || match(server.groups).length > page * per;
    return Response.json(
      { ocs: { meta: { status: "ok" }, data: { exact: { users: [], groups: [] }, users: slice(server.users), groups: slice(server.groups) } } },
      more ? { headers: { Link: `<http://cloud.example/ocs/v2.php/apps/files_sharing/api/v1/sharees?page=${page + 1}>; rel="next"` } } : {},
    );
  }
  if (method !== "PROPFIND") return new Response(null, { status: 405 });
  if (body.includes("current-user-principal")) return xml(multistatus(url.pathname, `<d:current-user-principal><d:href>/remote.php/dav/principals/users/alice/</d:href></d:current-user-principal>`));
  if (body.includes("home-set")) {
    return xml(multistatus(url.pathname, `<cal:calendar-home-set><d:href>/remote.php/dav/calendars/alice/</d:href></cal:calendar-home-set><card:addressbook-home-set><d:href>/remote.php/dav/addressbooks/users/alice/</d:href></card:addressbook-home-set>`));
  }
  if (/^\/remote\.php\/dav\/(calendars|addressbooks\/users)\/alice\/$/.test(url.pathname)) return xml(multistatus(url.pathname, `<d:resourcetype><d:collection/></d:resourcetype>`));
  const who = /^\/remote\.php\/dav\/principals\/users\/([^/]+)\/$/.exec(url.pathname)?.[1];
  if (who === "alice") return xml(multistatus(url.pathname, `<d:displayname>Alice</d:displayname><s:email-address>alice@cloud.example</s:email-address>`));
  return new Response(null, { status: 404 });
}

beforeEach(() => {
  Object.assign(server, usual);
  asked = [];
  resetDavFeatures();
  resetPrincipalCache();
  resetCardDavCaches();
  resetCalDavCaches();
  vi.stubGlobal("fetch", dav);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const count = (method: string, part = "") => asked.filter((a) => a.method === method && a.path.includes(part)).length;
/** Requests for what a principal is called, at its address. */
const read = () => asked.filter((a) => a.method === "PROPFIND" && a.body.includes("email-address")).map((a) => a.path);
const ctx = (p = provider()) => ({ account, provider: p, creds });
const ID = { bob: principalId("principals/users/bob"), carol: principalId("principals/users/carol"), staff: principalId("principals/groups/staff") };

describe("whether a server shares", () => {
  it("is what the server says in the DAV header for its home collection, for everyone behind it", async () => {
    expect(sharesKnown("caldav", provider().caldav)).toBeNull();
    const client = new CalDavClient(davOptions(provider().caldav!, creds));
    // Another resource may say something else (RFC 4918 §10.1).
    await client.addressBookHome();
    expect(sharesKnown("caldav", provider().caldav)).toBeNull();
    await client.listCalendars();
    expect(count("OPTIONS")).toBe(0);
    expect(sharesKnown("caldav", provider().caldav)).toBe(true);
    // The contact server is another one as far as the proxy knows.
    expect(sharesKnown("carddav", provider().carddav)).toBeNull();
    expect(await principalTransport(provider(), { ...creds, username: "bob" })).not.toBeNull();
    expect(asked.every((a) => a.headers.authorization === `Basic ${Buffer.from("alice:pw").toString("base64")}`)).toBe(true);
    forgetSharing(provider());
    expect(sharesKnown("caldav", provider().caldav)).toBeNull();
  });

  it("is asked of a server that has said nothing when someone needs to know, the calendar server first", async () => {
    expect(await principalTransport(provider(), creds)).not.toBeNull();
    expect(asked.filter((a) => a.method === "OPTIONS").map((a) => a.path)).toEqual(["/remote.php/dav/calendars/alice/"]);
    await principalTransport(provider(), creds);
    expect(count("OPTIONS")).toBe(1);
  });

  it("is no for a server that names another way of sharing, or none", async () => {
    server.dav = BAIKAL;
    expect(await principalTransport(provider(), creds)).toBeNull();
    expect([sharesKnown("caldav", provider().caldav), sharesKnown("carddav", provider().carddav)]).toEqual([false, false]);
    server.dav = NEXTCLOUD;
    await new CardDavClient(davOptions(provider().carddav!, creds)).davFeatures();
    expect(sharesKnown("carddav", provider().carddav)).toBe(true);
  });

  it("is not known of a server that can't be asked, or answers OPTIONS without a DAV header, which the user is told", async () => {
    server.down = true;
    await expect(principalTransport(provider(), creds)).rejects.toThrow();
    await expect(principalQuery({ accountId: "7" }, ctx())).rejects.toMatchObject({ type: "serverUnavailable", message: "the calendar or contact server didn't answer; try again later" });
    server.down = false;
    server.dav = null;
    await expect(principalQuery({ accountId: "7" }, ctx())).rejects.toMatchObject({ type: "serverUnavailable" });
    expect(sharesKnown("caldav", provider().caldav)).toBeNull();
    // A login the server refuses is said to be that, and the log names the server.
    const told = vi.spyOn(log, "warn");
    server.dav = NEXTCLOUD;
    resetCalDavCaches();
    resetCardDavCaches();
    vi.stubGlobal("fetch", async () => new Response(null, { status: 401 }));
    await expect(principalQuery({ accountId: "7" }, ctx())).rejects.toMatchObject({ type: "forbidden", message: "the calendar or contact server doesn't let this account look for people to share with" });
    expect(told.mock.calls.at(-1)![0]).toMatchObject({ server: "caldav cloud.example:443/remote.php/dav/" });
  });

  it("is what the setting says, without asking the server", async () => {
    server.dav = BAIKAL;
    expect(sharesKnown("caldav", provider("owncloud").caldav)).toBe(true);
    expect(await principalTransport(provider("owncloud"), creds)).not.toBeNull();
    server.dav = NEXTCLOUD;
    expect(sharesKnown("carddav", provider(undefined, "off").carddav)).toBe(false);
    expect(await principalTransport({ ...provider("off", "off"), }, creds)).toBeNull();
    expect(await principalTransport({ ...provider("off"), carddav: null }, creds)).toBeNull();
    expect(asked).toEqual([]);
  });
});

describe("the session", () => {
  it("doesn't name principals yet, and a request may", () => {
    const cfg = {
      publicUrl: "http://localhost:8080",
      limits: { maxConcurrentRequests: 10, maxObjectsInGet: 500, maxObjectsInSet: 500, maxSizeUpload: 1, maxSizeRequest: 1, maxCallsInRequest: 64 },
    } as unknown as AppConfig;
    expect(JSON.stringify(buildSession(cfg, "installation", account, provider("owncloud", "owncloud")))).not.toContain(PRINCIPALS_CAPABILITY);
    expect(KNOWN_CAPABILITIES.has(PRINCIPALS_CAPABILITY)).toBe(true);
  });
});

describe("Principal/query and Principal/get", () => {
  it("find users and groups through the server's sharee search", async () => {
    const all = await principalQuery({ accountId: "7", calculateTotal: true }, ctx());
    expect(all).toMatchObject({ canCalculateChanges: false, position: 0, total: 3, ids: [ID.bob, ID.carol, ID.staff] });
    const search = asked.find((a) => a.path.startsWith("/ocs/"))!;
    expect(search.headers).toMatchObject({ "ocs-apirequest": "true", authorization: expect.stringMatching(/^Basic /) });
    expect(new URLSearchParams(search.path.split("?")[1]).getAll("shareType[]")).toEqual(["0", "1"]);

    const got = await principalGet({ accountId: "7", ids: [ID.bob, ID.staff] }, ctx());
    expect(got.list).toEqual([
      { id: ID.bob, type: "individual", name: "Bob Marley", description: null, email: "bob@cloud.example", timeZone: null, capabilities: {}, accounts: null },
      { id: ID.staff, type: "group", name: "Staff", description: null, email: null, timeZone: null, capabilities: {}, accounts: null },
    ]);
    // Out of what the query found.
    expect(count("GET", "/ocs/")).toBe(1);
    expect(got.state).toBe(all.queryState);
  });

  it("read every page the server has, up to 100 of them", async () => {
    server.perPage = 25;
    server.users = Array.from({ length: 60 }, (_, i) => ({ label: `User ${String(i).padStart(2, "0")}`, value: { shareWith: `u${i}` } }));
    const all = await principalQuery({ accountId: "7", calculateTotal: true, limit: 10 }, ctx());
    expect([all.total, all.ids.length]).toEqual([61, 10]);
    expect(asked.filter((a) => a.path.startsWith("/ocs/")).map((a) => new URLSearchParams(a.path.split("?")[1]).get("page"))).toEqual(["1", "2", "3"]);

    resetPrincipalCache();
    asked = [];
    const told = vi.spyOn(log, "warn");
    server.perPage = 1;
    server.users = Array.from({ length: 150 }, (_, i) => ({ label: `User ${i}`, value: { shareWith: `u${i}` } }));
    expect((await principalQuery({ accountId: "7", calculateTotal: true }, ctx())).total).toBe(101);
    expect(count("GET", "/ocs/")).toBe(100);
    expect(told.mock.calls.map((c) => c[1])).toEqual(["the server has more users and groups to share with than the proxy reads"]);
    // Not said of a list that ends with the hundredth page.
    resetPrincipalCache();
    told.mockClear();
    server.users = server.users.slice(0, 100);
    server.groups = [];
    expect((await principalQuery({ accountId: "7", calculateTotal: true }, ctx())).total).toBe(100);
    expect(told).not.toHaveBeenCalled();
  });

  it("stop at a server that names a next page and gives nothing new", async () => {
    let pages = 0;
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) =>
      new URL(String(input)).pathname.startsWith("/ocs/") && ++pages
        ? Response.json({ ocs: { data: { users: [{ label: "Bob", value: { shareWith: "bob" } }], groups: [] } } }, { headers: { Link: `<x>; rel="next"` } })
        : dav(input, init));
    expect((await principalQuery({ accountId: "7" }, ctx())).ids).toEqual([ID.bob]);
    expect(pages).toBe(2);
  });

  it("say so in the log when an empty search lists nobody", async () => {
    const said = vi.spyOn(log, "info");
    server.users = [];
    server.groups = [];
    expect((await principalQuery({ accountId: "7", calculateTotal: true }, ctx())).total).toBe(0);
    await principalQuery({ accountId: "7", filter: { text: "nobody" } }, ctx());
    expect(said.mock.calls.map((c) => c[0])).toEqual([{ server: "caldav cloud.example:443/remote.php/dav/" }]);
    expect(String(said.mock.calls[0]![1])).toContain("user.search_min_length");
  });

  it("leave out the user themselves, whom ownCloud finds too", async () => {
    server.users = [{ label: "alice", value: { shareWith: "alice" } }, { label: "alicia", value: { shareWith: "alicia" } }];
    expect((await principalQuery({ accountId: "7", filter: { text: "ali" } }, ctx())).ids).toEqual([principalId("principals/users/alicia")]);
  });

  it("check each condition on what the search returns", async () => {
    const ids = async (filter: unknown) => (await principalQuery({ accountId: "7", filter }, ctx())).ids;
    expect(await ids({ text: "bob" })).toEqual([ID.bob]);
    expect(await ids({ name: "ar" })).toEqual([ID.bob, ID.carol]);
    expect(await ids({ name: "ar", type: "individual", email: "cloud" })).toEqual([ID.bob]);
    expect(await ids({ type: "group" })).toEqual([ID.staff]);
    await expect(ids({ operator: "AND", conditions: [] })).rejects.toMatchObject({ type: "unsupportedFilter" });
    await expect(ids({ timeZone: "UTC" })).rejects.toMatchObject({ type: "unsupportedFilter" });
    await expect(ids({ name: 3 })).rejects.toMatchObject({ type: "invalidArguments" });
    await expect(ids("bob")).rejects.toMatchObject({ type: "invalidArguments" });
    // The server's search also matches the login, which is no property of a Principal (RFC 9670 §2.4.1).
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) =>
      new URL(String(input)).pathname.startsWith("/ocs/")
        ? Response.json({ ocs: { data: { users: [{ label: "Robert", value: { shareWith: "bob" } }, { label: "Bobby", value: { shareWith: "bb" } }], groups: [] } } })
        : dav(input, init));
    resetPrincipalCache();
    expect(await ids({ text: "bob" })).toEqual([principalId("principals/users/bb")]);
  });

  it("start where the request says", async () => {
    const ids = async (args: object) => (await principalQuery({ accountId: "7", ...args }, ctx())).ids;
    expect(await ids({ position: 1, limit: 1 })).toEqual([ID.carol]);
    expect(await ids({ position: -1 })).toEqual([ID.staff]);
    expect(await ids({ position: -9 })).toEqual([ID.bob, ID.carol, ID.staff]);
    expect(await ids({ limit: 0 })).toEqual([]);
    expect(await ids({ anchor: ID.carol })).toEqual([ID.carol, ID.staff]);
    expect(await ids({ anchor: ID.carol, anchorOffset: -1, limit: 1 })).toEqual([ID.bob]);
    expect(await ids({ anchor: ID.bob, anchorOffset: -3 })).toEqual([ID.bob, ID.carol, ID.staff]);
    expect((await principalQuery({ accountId: "7", anchor: ID.staff }, ctx())).position).toBe(2);
    await expect(ids({ anchor: "nobody" })).rejects.toMatchObject({ type: "anchorNotFound" });
    await expect(ids({ limit: -1 })).rejects.toMatchObject({ type: "invalidArguments" });
    await expect(ids({ position: "5" })).rejects.toMatchObject({ type: "invalidArguments" });
    await expect(ids({ sort: [{ property: "name" }] })).rejects.toMatchObject({ type: "unsupportedSort" });
  });

  it("read a list once for five minutes, for every page a client asks of it", async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 0, 1), toFake: ["Date"] });
    const first = await principalQuery({ accountId: "7", position: 0, limit: 2 }, ctx());
    const [second, everyone] = await Promise.all([principalQuery({ accountId: "7", position: 2, limit: 2 }, ctx()), principalGet({ accountId: "7", ids: null, properties: ["id"] }, ctx())]);
    expect([first.ids, second.ids, everyone.list.length]).toEqual([[ID.bob, ID.carol], [ID.staff], 3]);
    expect(count("GET", "/ocs/")).toBe(1);
    expect(new Set([first.queryState, second.queryState, everyone.state]).size).toBe(1);

    // The list being read stays the one it was, whoever joined meanwhile; another search says so in the state.
    server.users = [...server.users, { label: "Dora", value: { shareWith: "dora" } }];
    vi.setSystemTime(Date.UTC(2026, 0, 1, 0, 4, 59));
    expect(await principalQuery({ accountId: "7", calculateTotal: true }, ctx())).toMatchObject({ total: 3, queryState: first.queryState });
    expect((await principalQuery({ accountId: "7", filter: { text: "DORA" } }, ctx())).queryState).not.toBe(first.queryState);
    await principalQuery({ accountId: "7", filter: { text: "dora" } }, ctx());
    expect(count("GET", "/ocs/")).toBe(2);
    vi.setSystemTime(Date.UTC(2026, 0, 1, 0, 5, 0));
    expect((await principalQuery({ accountId: "7", calculateTotal: true }, ctx())).total).toBe(4);
    await expect(principalGet({ accountId: "7", ids: null }, { ...ctx(), maxObjectsInGet: 3 })).rejects.toMatchObject({ type: "requestTooLarge" });
  });

  it("run a search again after it failed", async () => {
    let fails = true;
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => (fails && new URL(String(input)).pathname.startsWith("/ocs/") ? new Response(null, { status: 503 }) : dav(input, init)));
    await expect(principalQuery({ accountId: "7" }, ctx())).rejects.toMatchObject({ type: "serverUnavailable" });
    fails = false;
    expect((await principalQuery({ accountId: "7" }, ctx())).ids).toHaveLength(3);
  });

  it("find a principal by its id through the search, under the one spelling of its name", async () => {
    server.perPage = 2;
    server.users = [...server.users, ...Array.from({ length: 30 }, (_, i) => ({ label: `bob${i}`, value: { shareWith: `bob${i}` } }))];
    server.groups = [...server.groups, { label: "a+b", value: { shareWith: "a+b" } }];
    // The same bytes in another spelling of base64url are not the id of bob.
    const alias = `${ID.bob.slice(0, -1)}J`;
    expect(Buffer.from(alias, "base64url").toString()).toBe("principals/users/bob");
    const ids = [ID.bob, principalId("principals/groups/a+b"), principalId("principals/users/nobody"), principalId("principals/users/BOB"), principalId("principals/groups/bob"), principalId("principals/users/alice"), alias, "not an id"];
    const got = await principalGet({ accountId: "7", ids, properties: ["name", "type"] }, ctx());
    expect(got.list).toEqual([{ id: ID.bob, name: "Bob Marley", type: "individual" }, { id: ids[1], name: "a+b", type: "group" }]);
    expect(got.notFound).toEqual(ids.slice(2));
    // One page for each name asked of the server; the user's own, the alias and what is no id cost
    // nothing, and nothing is kept of them.
    expect(count("GET", "/ocs/")).toBe(5);
    const junk = Array.from({ length: 2000 }, (_, i) => `junk ${i}`);
    expect((await principalGet({ accountId: "7", ids: junk }, ctx())).notFound).toHaveLength(2000);
    // Nothing is read at the address of a principal, and nothing is asked twice.
    expect(read()).toEqual([]);
    await principalGet({ accountId: "7", ids }, ctx());
    expect(count("GET", "/ocs/")).toBe(5);
  });

  it("read the user's own principal at its address, under the account's id", async () => {
    const got = await principalGet({ accountId: "7", ids: ["7"], properties: ["name", "email"] }, ctx());
    expect(got.list).toEqual([{ id: "7", name: "Alice", email: "alice@cloud.example" }]);
    await principalGet({ accountId: "7", ids: ["7"] }, ctx());
    expect(read()).toEqual(["/remote.php/dav/principals/users/alice/"]);
    await expect(principalGet({ accountId: "7", ids: [3 as never] }, ctx())).rejects.toMatchObject({ type: "invalidArguments" });
    await expect(principalGet({ accountId: "7", ids: "7" as never }, ctx())).rejects.toMatchObject({ type: "invalidArguments" });

    resetPrincipalCache();
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) =>
      String(init?.body).includes("email-address") ? new Response(null, { status: 404 }) : dav(input, init));
    expect((await principalGet({ accountId: "7", ids: ["7"] }, ctx())).notFound).toEqual(["7"]);
  });

  it("have a server sent 500 requests for one account while its directory is kept", async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 0, 1), toFake: ["Date"] });
    const made = (from: number, n: number) => Array.from({ length: n }, (_, i) => principalId(`principals/users/x${from + i}`));
    await principalGet({ accountId: "7", ids: ["7"] }, ctx());
    expect((await principalGet({ accountId: "7", ids: made(0, 499) }, ctx())).notFound).toHaveLength(499);
    await expect(principalQuery({ accountId: "7", filter: { text: "one more" } }, ctx())).rejects.toMatchObject({ type: "serverUnavailable" });
    expect(count("GET", "/ocs/") + read().length).toBe(500);
    // What it was told before is still answered, and another account is not held back.
    expect((await principalGet({ accountId: "7", ids: made(0, 3) }, ctx())).notFound).toHaveLength(3);
    expect((await principalGet({ accountId: "8", ids: made(0, 2) }, { ...ctx(), account: { ...account, id: 8 } })).notFound).toHaveLength(2);
    vi.setSystemTime(Date.UTC(2026, 0, 1, 0, 5, 0));
    expect((await principalQuery({ accountId: "7", filter: { text: "one more" } }, ctx())).ids).toEqual([]);
  });

  it("say what went wrong in words for the user, and the server's own in the log", async () => {
    const told = vi.spyOn(log, "warn");
    const answering = (res: () => Response | Promise<Response>) => {
      resetPrincipalCache();
      vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => (new URL(String(input)).pathname.includes("/ocs/") ? res() : dav(input, init)));
    };
    const query = () => principalQuery({ accountId: "7" }, ctx());
    answering(() => new Response("no", { status: 403 }));
    await expect(query()).rejects.toMatchObject({ type: "forbidden", message: "the calendar or contact server doesn't let this account look for people to share with" });
    answering(() => new Response(null, { status: 404 }));
    await expect(query()).rejects.toMatchObject({ type: "serverFail", message: expect.stringContaining("Files sharing app") });
    answering(() => new Response("<html>sign in</html>", { status: 200 }));
    await expect(query()).rejects.toMatchObject({ type: "serverFail", message: "the server's answer about people to share with could not be read" });
    answering(() => new Response(null, { status: 503 }));
    await expect(query()).rejects.toMatchObject({ type: "serverUnavailable" });
    answering(() => Promise.reject(new TypeError("fetch failed")));
    await expect(principalGet({ accountId: "7", ids: [ID.bob] }, ctx())).rejects.toMatchObject({ type: "serverUnavailable", message: "the calendar or contact server didn't answer; try again later" });
    expect(told.mock.calls.map((c) => [(c[0] as { err: string }).err, c[1]])).toEqual([
      ["sharee search failed with status 403", "the server could not be asked who to share with"],
      ["sharee search failed with status 404", "the server could not be asked who to share with"],
      ["sharee search: the answer is not JSON", "the server could not be asked who to share with"],
      ["sharee search failed with status 503", "the server could not be asked who to share with"],
      ["fetch failed", "the server could not be asked who to share with"],
    ]);
    expect((told.mock.calls[0]![0] as { server: string }).server).toBe("caldav cloud.example:443/remote.php/dav/");

    // The user's own principal the same way.
    resetPrincipalCache();
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => (String(init?.body).includes("email-address") ? new Response(null, { status: 500 }) : dav(input, init)));
    await expect(principalGet({ accountId: "7", ids: ["7"] }, ctx())).rejects.toMatchObject({ type: "serverUnavailable" });
  });
});

describe("every method of sharing", () => {
  const calls: [string, (c: ReturnType<typeof ctx>, accountId: string) => Promise<unknown>][] = [
    ["Principal/get", (c, accountId) => principalGet({ accountId, ids: null }, c)],
    ["Principal/query", (c, accountId) => principalQuery({ accountId }, c)],
    ["Principal/changes", (c, accountId) => principalChanges({ accountId }, c)],
    ["Principal/set", (c, accountId) => principalSet({ accountId }, c)],
    ["ShareNotification/get", (c, accountId) => shareNotificationGet({ accountId }, c)],
    ["ShareNotification/query", (c, accountId) => shareNotificationQuery({ accountId }, c)],
    ["ShareNotification/changes", (c, accountId) => shareNotificationChanges({ accountId, sinceState: "0" }, c)],
    ["ShareNotification/queryChanges", (c, accountId) => shareNotificationQueryChanges({ accountId, sinceQueryState: "0" }, c)],
    ["ShareNotification/set", (c, accountId) => shareNotificationSet({ accountId }, c)],
  ];

  it.each(calls)("%s is refused for another account, and where no server shares", async (_name, call) => {
    await expect(call(ctx(), "8")).rejects.toMatchObject({ type: "accountNotFound" });
    await expect(call(ctx(provider("off", "off")), "7")).rejects.toMatchObject({ type: "accountNotSupportedByMethod" });
    server.dav = BAIKAL;
    await expect(call(ctx(), "7")).rejects.toMatchObject({ type: "accountNotSupportedByMethod" });
  });
});

describe("what can't be done here", () => {
  it("is saying what changed in a directory that isn't the proxy's", async () => {
    await expect(principalChanges({ accountId: "7" }, ctx())).rejects.toMatchObject({ type: "cannotCalculateChanges" });
  });

  it("is changing a principal", async () => {
    const out = await principalSet({ accountId: "7", create: { a: { name: "x" } }, update: { "7": { name: "Me" } }, destroy: [ID.bob] }, ctx());
    expect(out).toMatchObject({ created: null, updated: null, destroyed: null });
    expect(out.newState).toBe(out.oldState);
    expect([out.notCreated, out.notUpdated, out.notDestroyed]).toEqual([{ a: { type: "forbidden" } }, { "7": { type: "forbidden" } }, { [ID.bob]: { type: "forbidden" } }]);
    expect(await principalSet({ accountId: "7", ifInState: out.oldState }, ctx())).toMatchObject({ notCreated: null, notUpdated: null, notDestroyed: null });
    await expect(principalSet({ accountId: "7", ifInState: "another" }, ctx())).rejects.toMatchObject({ type: "stateMismatch" });
  });

  it("is reading a notification of a share, as the server keeps none", async () => {
    expect(await shareNotificationQuery({ accountId: "7", calculateTotal: true }, ctx())).toEqual({ accountId: "7", queryState: "0", canCalculateChanges: true, position: 0, ids: [], total: 0 });
    expect(await shareNotificationGet({ accountId: "7", ids: ["n1"] }, ctx())).toEqual({ accountId: "7", state: "0", list: [], notFound: ["n1"] });
    expect((await shareNotificationGet({ accountId: "7", ids: null }, ctx())).notFound).toEqual([]);
    expect(await shareNotificationChanges({ accountId: "7", sinceState: "0" }, ctx())).toMatchObject({ newState: "0", created: [], destroyed: [] });
    await expect(shareNotificationChanges({ accountId: "7", sinceState: "x" }, ctx())).rejects.toMatchObject({ type: "cannotCalculateChanges" });
    expect(await shareNotificationQueryChanges({ accountId: "7", sinceQueryState: "0", calculateTotal: true }, ctx())).toEqual({ accountId: "7", oldQueryState: "0", newQueryState: "0", removed: [], added: [], total: 0 });
    await expect(shareNotificationQueryChanges({ accountId: "7", sinceQueryState: "x" }, ctx())).rejects.toMatchObject({ type: "cannotCalculateChanges" });
    // RFC 9670 §3.3: only destroy is offered.
    const set = await shareNotificationSet({ accountId: "7", create: { a: {} }, update: { n1: {} }, destroy: ["n1"] }, ctx());
    expect([set.notCreated, set.notUpdated, set.notDestroyed]).toEqual([{ a: { type: "forbidden" } }, { n1: { type: "forbidden" } }, { n1: { type: "notFound" } }]);
    await expect(shareNotificationSet({ accountId: "7", ifInState: "9" }, ctx())).rejects.toMatchObject({ type: "stateMismatch" });
  });
});

describe("principal addresses", () => {
  it("turn into ids and back", () => {
    expect(principalUriOf(principalId("principals/users/bob"))).toBe("principals/users/bob");
    expect(principalUriOf(principalId("principals/groups/Staff Team"))).toBe("principals/groups/Staff Team");
    for (const not of ["principals/users/", "principals/system/system", "principals/users/a/b", "../principals/users/bob", "principals/users/..", "principals/groups/.", `principals/users/${"x".repeat(300)}`]) {
      expect(principalUriOf(Buffer.from(not).toString("base64url"))).toBeNull();
    }
    expect(principalUriOf("7")).toBeNull();
    expect(principalUriOf("a b")).toBeNull();
  });

  it("are read from the URL of a principal", () => {
    expect(principalUriFromHref("/remote.php/dav/principals/users/bob/")).toBe("principals/users/bob");
    expect(principalUriFromHref("/remote.php/dav/principals/groups/Staff%20Team")).toBe("principals/groups/Staff Team");
    for (const not of ["/remote.php/dav/principals/system/system/", "/remote.php/dav/principals/users/%E0%A4%A/", "/remote.php/dav/principals/users/%2E%2E/", "/remote.php/dav/principals/users/a%2Fb/", "/alice/"]) {
      expect(principalUriFromHref(not)).toBeNull();
    }
  });
});

describe("what a server answers", () => {
  it("is read from Nextcloud's sharee search and from ownCloud's", () => {
    const nextcloud = { ocs: { data: { exact: { users: [{ label: "Bob", value: { shareWith: "bob" }, shareWithDisplayNameUnique: "bob@x.test" }], groups: [] }, users: [{ label: "Bob", value: { shareWith: "bob" } }, { label: "Eve", value: { shareWith: "eve @home" }, shareWithDisplayNameUnique: "eve @home" }], groups: [{ label: "", value: { shareWith: "staff" } }], remotes: [{ label: "x", value: { shareWith: "x@y" } }] } } };
    expect(parseSharees(nextcloud)).toEqual([
      { uri: "principals/users/bob", type: "individual", name: "Bob", email: "bob@x.test" },
      // A login is no address for having an @ in it.
      { uri: "principals/users/eve @home", type: "individual", name: "Eve", email: null },
      { uri: "principals/groups/staff", type: "group", name: "staff", email: null },
    ]);
    const owncloud = { ocs: { data: { exact: { users: [], groups: [], remotes: [] }, users: [{ label: "bob", value: { shareType: 0, shareWith: "bob", userType: 0 } }], groups: [], remotes: [] } } };
    expect(parseSharees(owncloud)).toEqual([{ uri: "principals/users/bob", type: "individual", name: "bob", email: null }]);
  });

  it("is read as nothing when it is something else, or names what can have no id", () => {
    for (const odd of [null, 3, "x", [], {}, { ocs: null }, { ocs: { data: { users: "bob", groups: [null, 3, { value: null }, { value: { shareWith: 7 } }, { value: { shareWith: "" } }, { value: { shareWith: "a/b" } }, { value: { shareWith: ".." } }, { value: { shareWith: "界".repeat(64) } }] } } }]) {
      expect(parseSharees(odd)).toEqual([]);
    }
    expect(parsePrincipals("not xml")).toEqual([]);
  });

  it("is read for the name and the address of a principal", () => {
    const principal = (href: string, props: string) => `<d:response><d:href>${href}</d:href><d:propstat><d:prop>${props}</d:prop></d:propstat></d:response>`;
    const xml =
      `<d:multistatus xmlns:d="DAV:" xmlns:s="http://sabredav.org/ns" xmlns:cal="urn:ietf:params:xml:ns:caldav">` +
      principal("/dav/principals/users/dave/", `<d:displayname>Dave &amp; Co</d:displayname><cal:calendar-user-address-set><d:href>/dav/principals/users/dave/</d:href><d:href>mailto:dave@x.test</d:href></cal:calendar-user-address-set>`) +
      principal("/dav/principals/users/erin/", `<s:email-address>erin@x.test</s:email-address>`) +
      principal("/dav/principals/users/finn/", `<s:email-address>not an address</s:email-address>`) +
      principal("/dav/principals/groups/staff/", `<d:displayname>Staff</d:displayname>`) +
      principal("/elsewhere/", `<d:displayname>x</d:displayname>`) +
      `</d:multistatus>`;
    expect(parsePrincipals(xml)).toEqual([
      { uri: "principals/users/dave", type: "individual", name: "Dave & Co", email: "dave@x.test" },
      { uri: "principals/users/erin", type: "individual", name: "erin", email: "erin@x.test" },
      { uri: "principals/users/finn", type: "individual", name: "finn", email: null },
      { uri: "principals/groups/staff", type: "group", name: "Staff", email: null },
    ]);
  });
});
