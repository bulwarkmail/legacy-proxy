// Who a calendar or an address book is shared with, read from a server that
// shares the way ownCloud and Nextcloud do, and changed there. The server is
// on globalThis.fetch.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetCardDavCaches } from "../../src/carddav/client.js";
import { resetCalDavCaches } from "../../src/caldav/client.js";
import { keepDavFeaturesIn, resetDavFeatures } from "../../src/carddav/features.js";
import { PRINCIPALS_CAPABILITY } from "../../src/jmap/capabilities.js";
import { buildSession } from "../../src/jmap/session.js";
import type { AppConfig } from "../../src/util/config.js";
import { calendarGet, calendarSet, type CalendarCtx } from "../../src/jmap/methods/calendars.js";
import { addressBookGet, addressBookSet } from "../../src/jmap/methods/contacts.js";
import { forgetSharing, principalId } from "../../src/sharing/owncloud.js";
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
  invite: sharee("principal:principals/users/bob", "read-write") + sharee("principal:principals/groups/Staff+Team", "read") + sharee("principal:principals/groups/a%2Bb", "read"),
  /** What a share request is answered with. */
  status: 200,
};
const server = { ...usual };
/** The share requests the server got. */
let posts: { path: string; body: string }[] = [];

/** As both servers do: a sharee they don't know, or the user themselves, is left out without a word. */
function share(body: string): void {
  const sharees = new Map([...server.invite.matchAll(/<oc:user><d:href>([^<]*)<\/d:href>.*?<oc:(read|read-write)\/>/g)].map((m) => [m[1]!, m[2] as "read" | "read-write"]));
  for (const m of body.matchAll(/<O:(set|remove)><D:href>([^<]*)<\/D:href>(<O:read-write\/>)?/g)) {
    if (m[1] === "remove") sharees.delete(m[2]!);
    else if (!/nobody|users\/alice$/.test(m[2]!)) sharees.set(m[2]!, m[3] ? "read-write" : "read");
  }
  server.invite = [...sharees].map(([href, access]) => sharee(href, access)).join("");
}

const NS = `xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav" xmlns:card="urn:ietf:params:xml:ns:carddav" xmlns:cs="http://calendarserver.org/ns/" xmlns:oc="http://owncloud.org/ns"`;
const response = (href: string, props: string, missing = "") =>
  `<d:response><d:href>${href}</d:href><d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>` +
  (missing ? `<d:propstat><d:prop>${missing}</d:prop><d:status>HTTP/1.1 404 Not Found</d:status></d:propstat>` : "") +
  `</d:response>`;
const collection = (kind: "cal:calendar" | "card:addressbook", href: string, owner: string, invite: string | null, ctag: string, acl = true) =>
  response(
    href,
    `<d:resourcetype><d:collection/><${kind}/></d:resourcetype><d:displayname>x</d:displayname><cs:getctag>${ctag}</cs:getctag>` +
      `<cal:supported-calendar-component-set><cal:comp name="VEVENT"/></cal:supported-calendar-component-set>` +
      `<d:current-user-privilege-set><d:privilege><d:write-content/></d:privilege>${acl ? "<d:privilege><d:write-acl/></d:privilege>" : ""}</d:current-user-privilege-set>` +
      `<d:owner><d:href>${owner}</d:href></d:owner>` +
      (invite === null ? "" : `<oc:invite>${invite}</oc:invite>`),
    invite === null ? "<oc:invite/>" : "",
  );

/** The methods the server was asked. */
let asked: string[] = [];

async function dav(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
  const { pathname } = new URL(String(input));
  asked.push(String(init.method));
  const body = String(init.body ?? "");
  const xml = (inner: string) => new Response(`<?xml version="1.0"?><d:multistatus ${NS}>${inner}</d:multistatus>`, { status: 207, headers: { DAV: server.dav } });
  if (init.method === "POST") {
    posts.push({ path: pathname, body });
    if (server.status === 200) share(body);
    return new Response(null, { status: server.status });
  }
  if (init.method !== "PROPFIND") return new Response(null, { status: 207, headers: { DAV: server.dav } });
  if (body.includes("<D:prop><O:invite/></D:prop>")) return xml(response(pathname, `<oc:invite>${server.invite}</oc:invite>`));
  if (body.includes("current-user-principal")) return xml(response(pathname, `<d:current-user-principal><d:href>${ALICE}</d:href></d:current-user-principal>`));
  if (body.includes("home-set")) {
    return xml(response(pathname, `<cal:calendar-home-set><d:href>/remote.php/dav/calendars/alice/</d:href></cal:calendar-home-set><card:addressbook-home-set><d:href>/remote.php/dav/addressbooks/users/alice/</d:href></card:addressbook-home-set>`));
  }
  if (pathname === "/remote.php/dav/calendars/alice/") {
    return xml(
      response(pathname, `<d:resourcetype><d:collection/></d:resourcetype>`, "<oc:invite/>") +
        collection("cal:calendar", "/remote.php/dav/calendars/alice/personal/", ALICE, server.invite, "c1") +
        // The user's own without write-acl, as Nextcloud's birthday calendar.
        collection("cal:calendar", "/remote.php/dav/calendars/alice/private/", ALICE, "", "c2", false) +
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
  posts = [];
  asked = [];
  keepDavFeaturesIn(null);
  resetDavFeatures();
  resetCardDavCaches();
  resetCalDavCaches();
  vi.stubGlobal("fetch", dav);
});
afterEach(() => vi.unstubAllGlobals());

const ID = { bob: principalId("principals/users/bob"), team: principalId("principals/groups/Staff Team"), ab: principalId("principals/groups/a+b") };
const READ = { mayReadFreeBusy: true, mayReadItems: true, mayWriteAll: false, mayWriteOwn: false, mayUpdatePrivate: false, mayRSVP: false, mayAdmin: false, mayShare: false, mayDelete: false };
const ID_CAROL = principalId("principals/users/carol");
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

});

describe("changing who a collection is shared with", () => {
  const PERSONAL = "/remote.php/dav/calendars/alice/personal/";
  const calendarsOf = async (p = provider()) => (await calendarGet({ accountId: "7" }, ctx(p))).list;
  const booksOf = async () => (await addressBookGet({ accountId: "7", ids: null }, ctx())).list;
  const setCalendar = async (patch: Record<string, unknown>, at = 0, p = provider()) => {
    const id = (await calendarsOf(p))[at]!.id;
    const out = await calendarSet({ accountId: "7", update: { [id]: patch } }, ctx(p));
    return { id, out, refusal: out.notUpdated?.[id] as { type: string; description?: string; properties?: string[] } | undefined };
  };

  it("is offered for the user's own collections on a server that shares", async () => {
    expect((await calendarsOf()).map((c) => c.myRights.mayShare)).toEqual([true, false, false]);
    expect((await booksOf()).map((b) => b.myRights.mayShare)).toEqual([true, true]);
    resetCalDavCaches();
    expect((await calendarsOf(provider("off"))).map((c) => c.myRights.mayShare)).toEqual([false, false, false]);
  });

  it("adds, changes and takes away a sharee, each under the name the server has for them", async () => {
    const before = (await calendarGet({ accountId: "7" }, ctx())).state;
    const { id, out } = await setCalendar({ [`shareWith/${ID_CAROL}`]: READ, [`shareWith/${ID.bob}`]: READ, [`shareWith/${ID.team}`]: null, [`shareWith/${ID.ab}`]: READ });
    expect(out.updated).toEqual({ [id]: null });
    expect(posts).toEqual([
      {
        path: PERSONAL,
        body:
          `<?xml version="1.0" encoding="utf-8"?>\n<O:share xmlns:D="DAV:" xmlns:O="http://owncloud.org/ns">` +
          `<O:set><D:href>principal:principals/users/carol</D:href></O:set><O:set><D:href>principal:principals/users/bob</D:href></O:set>` +
          `<O:remove><D:href>principal:principals/groups/Staff+Team</D:href></O:remove></O:share>`,
      },
    ]);
    expect(out.newState).not.toBe(before);
    expect((await calendarsOf())[0]!.shareWith).toEqual({ [ID.bob]: READ, [ID.ab]: READ, [ID_CAROL]: READ });
  });

  it("writes the name of a new group as the server does", async () => {
    const group = principalId("principals/groups/x+y & z");
    await setCalendar({ [`shareWith/${group}`]: WRITE });
    expect(posts[0]!.body).toContain(`<O:set><D:href>principal:principals/groups/x%2By%20%26%20z</D:href><O:read-write/></O:set>`);
    server.dav = OWNCLOUD;
    server.invite = "";
    resetCalDavCaches();
    await setCalendar({ [`shareWith/${group}`]: WRITE });
    expect(posts[1]!.body).toContain(`<O:set><D:href>principal:principals/groups/x+y &amp; z</D:href><O:read-write/></O:set>`);
  });

  it("takes shareWith whole: as it is for nothing, else for what differs", async () => {
    const [cal] = await calendarsOf();
    expect((await setCalendar({ name: "x", shareWith: cal!.shareWith })).refusal).toBeUndefined();
    expect(posts).toEqual([]);
    expect((await setCalendar({ shareWith: { [ID.bob]: WRITE, [ID_CAROL]: WRITE } })).refusal).toBeUndefined();
    expect(posts).toHaveLength(1);
    expect((await calendarsOf())[0]!.shareWith).toEqual({ [ID.bob]: WRITE, [ID_CAROL]: WRITE });
    expect((await setCalendar({ shareWith: null })).refusal).toBeUndefined();
    expect((await calendarsOf())[0]!.shareWith).toBeNull();
  });

  it("sends no more than ten changes in a request", async () => {
    const many = Object.fromEntries(Array.from({ length: 23 }, (_, i) => [`shareWith/${principalId(`principals/users/u${i}`)}`, READ]));
    expect((await setCalendar(many)).refusal).toBeUndefined();
    expect(posts.map((p) => p.body.split("<O:set>").length - 1)).toEqual([10, 10, 3]);
  });

  it("refuses rights the server has no share for, before anything is sent", async () => {
    const asking = async (rights: unknown, id = ID_CAROL) => (await setCalendar({ name: "renamed", [`shareWith/${id}`]: rights })).refusal;
    expect(await asking({ ...WRITE, mayShare: true, mayDelete: true })).toMatchObject({ type: "invalidProperties", description: "the server has no share that lets someone share or delete the calendar", properties: [`shareWith/${ID_CAROL}`] });
    expect(await asking({ ...READ, mayReadItems: false })).toMatchObject({ type: "invalidProperties", description: "the server has no share for free and busy times alone" });
    expect(await asking({ ...READ, mayRSVP: true })).toMatchObject({ type: "invalidProperties" });
    expect(await asking("read")).toMatchObject({ type: "invalidProperties", description: "the rights must be an object" });
    expect(await asking(READ, "7")).toMatchObject({ type: "invalidProperties", description: "no such user or group" });
    expect((await setCalendar({ shareWith: [] })).refusal).toMatchObject({ type: "invalidProperties", properties: ["shareWith"] });
    // Nor is a name the calendar can't have set along with a share.
    expect((await setCalendar({ name: "", [`shareWith/${ID_CAROL}`]: READ })).refusal).toMatchObject({ type: "invalidProperties", properties: ["name"] });
    expect(posts).toEqual([]);
    expect(asked.filter((m) => m === "PROPPATCH")).toEqual([]);
    // Taking away someone it isn't shared with, or what is no one, is nothing to do.
    expect((await setCalendar({ [`shareWith/${ID_CAROL}`]: null, "shareWith/7": null })).refusal).toBeUndefined();
    expect(posts).toEqual([]);
  });

  it("refuses for a collection that is not the user's to share", async () => {
    expect((await setCalendar({ [`shareWith/${ID_CAROL}`]: READ }, 2)).refusal).toMatchObject({ type: "forbidden" });
    resetCalDavCaches();
    expect((await setCalendar({ [`shareWith/${ID_CAROL}`]: READ }, 0, provider("off"))).refusal).toMatchObject({ type: "forbidden", description: expect.stringContaining("ownCloud and Nextcloud") });
    expect(posts).toEqual([]);
  });

  it("says who the server didn't share with, as it says nothing itself", async () => {
    const nobody = principalId("principals/users/nobody");
    const self = principalId("principals/users/alice");
    const { refusal } = await setCalendar({ [`shareWith/${nobody}`]: READ, [`shareWith/${ID_CAROL}`]: READ, [`shareWith/${self}`]: WRITE });
    expect(refusal).toEqual({
      type: "invalidProperties",
      description: "the server didn't take the change for nobody, alice: it knows no such user or group, or doesn't share with them",
      properties: [`shareWith/${nobody}`, `shareWith/${self}`],
    });
    // What the server did take is there for the next reading.
    expect(Object.keys((await calendarsOf())[0]!.shareWith!)).toContain(ID_CAROL);
  });

  it("says so when the server doesn't answer", async () => {
    await calendarsOf();
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => (init?.method === "POST" ? Promise.reject(new TypeError("fetch failed")) : dav(input, init)));
    expect((await setCalendar({ [`shareWith/${ID_CAROL}`]: READ })).refusal).toEqual({ type: "serverFail", description: "the calendar or contact server didn't answer; try again later" });
  });

  it("passes on that the server refused", async () => {
    server.status = 403;
    expect((await setCalendar({ [`shareWith/${ID_CAROL}`]: READ })).refusal).toEqual({ type: "forbidden", description: "the server doesn't let this account change who it is shared with" });
    server.status = 500;
    expect((await setCalendar({ [`shareWith/${ID_CAROL}`]: READ })).refusal).toEqual({ type: "serverFail", description: "the server didn't change who it is shared with (status 500)" });
  });

  it("does the same for an address book", async () => {
    const [book] = await booksOf();
    const set = async (patch: Record<string, unknown>) => (await addressBookSet({ accountId: "7", update: { [book!.id]: patch } } as never, ctx() as never)) as { updated?: unknown; notUpdated?: Record<string, { type: string }> };
    expect((await set({ name: "x", shareWith: book!.shareWith })).notUpdated ?? null).toBeNull();
    expect(posts).toEqual([]);
    expect((await set({ [`shareWith/${ID_CAROL}`]: { mayRead: true, mayWrite: true, mayShare: false, mayDelete: false }, [`shareWith/${ID.bob}`]: null })).notUpdated ?? null).toBeNull();
    expect(posts.map((p) => p.path)).toEqual(["/remote.php/dav/addressbooks/users/alice/contacts/"]);
    expect((await booksOf())[0]!.shareWith).toMatchObject({ [ID_CAROL]: { mayRead: true, mayWrite: true } });
    expect((await set({ [`shareWith/${ID.bob}`]: { mayRead: true, mayWrite: true, mayShare: true, mayDelete: true } })).notUpdated).toMatchObject({ [book!.id]: { type: "invalidProperties" } });
    expect((await set({ [`shareWith/${ID.bob}`]: { mayRead: false } })).notUpdated).toMatchObject({ [book!.id]: { type: "invalidProperties" } });
    const made = (await addressBookSet({ accountId: "7", create: { n: { name: "New", shareWith: null } } } as never, ctx() as never)) as { created?: object; notCreated?: object };
    expect(made.notCreated ?? null).toBeNull();
  });
});

describe("the session", () => {
  const cfg = {
    publicUrl: "http://localhost:8080",
    limits: { maxConcurrentRequests: 10, maxObjectsInGet: 500, maxObjectsInSet: 500, maxSizeUpload: 1, maxSizeRequest: 1, maxCallsInRequest: 64 },
  } as unknown as AppConfig;
  const session = (p = provider()) => buildSession(cfg, "installation", account, p);

  it("has RFC 9670 once a server said it shares, and from the start where the setting says so", async () => {
    const before = session();
    expect(JSON.stringify(before)).not.toContain(PRINCIPALS_CAPABILITY);
    await calendarGet({ accountId: "7" }, ctx());
    const after = session();
    expect(after.capabilities[PRINCIPALS_CAPABILITY]).toEqual({});
    expect(after.accounts["7"]!.accountCapabilities[PRINCIPALS_CAPABILITY]).toEqual({ currentUserPrincipalId: "7" });
    expect(after.primaryAccounts[PRINCIPALS_CAPABILITY]).toBe("7");
    expect(after.state).not.toBe(before.state);

    expect(JSON.stringify(session(provider("off")))).not.toContain(PRINCIPALS_CAPABILITY);
    resetDavFeatures();
    expect(session(provider("owncloud")).capabilities[PRINCIPALS_CAPABILITY]).toEqual({});
  });

  it("knows what a server said after a restart, and not what a server of other settings said", async () => {
    const meta = new Map<string, string>();
    const store = { meta: (k: string) => meta.get(k), setMeta: (k: string, v: string) => void meta.set(k, v) };
    keepDavFeaturesIn(store);
    await calendarGet({ accountId: "7" }, ctx());
    expect([...meta]).toEqual([["dav caldav cloud.example:443/remote.php/dav/", NEXTCLOUD.replaceAll(" ", "")]]);
    // A restart.
    keepDavFeaturesIn(store);
    expect(session().capabilities[PRINCIPALS_CAPABILITY]).toEqual({});
    forgetSharing(provider());
    expect(JSON.stringify(session())).not.toContain(PRINCIPALS_CAPABILITY);
    keepDavFeaturesIn(store);
    expect(JSON.stringify(session())).not.toContain(PRINCIPALS_CAPABILITY);
  });
});
