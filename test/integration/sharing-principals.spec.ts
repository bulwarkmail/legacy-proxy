// Who a calendar can be shared with, and sharing it, against a real Nextcloud
// or ownCloud.
// Skipped unless SHARING_HOST is set. The server needs two users, alice and
// bob, with the password in SHARING_PASSWORD, and a group staff, e.g. for a
// throwaway Nextcloud:
//
//   docker run -d -p 8089:80 -e SQLITE_DATABASE=nc -e NEXTCLOUD_ADMIN_USER=alice \
//     -e NEXTCLOUD_ADMIN_PASSWORD=... -e NEXTCLOUD_TRUSTED_DOMAINS=localhost nextcloud
//   docker exec -u www-data -e OC_PASS=... <id> php occ user:add --password-from-env bob
//   docker exec -u www-data <id> php occ group:add staff
//
//   SHARING_HOST=localhost SHARING_PORT=8089 SHARING_SECURE=0 SHARING_PASSWORD=... \
//     npm run test:integration -- sharing-principals

import { beforeEach, describe, expect, it } from "vitest";
import { CalDavClient, resetCalDavCaches } from "../../src/caldav/client.js";
import { davOptions, resetCardDavCaches } from "../../src/carddav/client.js";
import { calendarGet, calendarSet, type CalendarCtx } from "../../src/jmap/methods/calendars.js";
import { addressBookGet, addressBookSet } from "../../src/jmap/methods/contacts.js";
import { principalGet, principalQuery, resetPrincipalCache } from "../../src/jmap/methods/principals.js";
import { resetDavFeatures } from "../../src/carddav/features.js";
import { principalId, principalTransport, sharesKnown } from "../../src/sharing/owncloud.js";
import type { AccountRow } from "../../src/state/store.js";
import type { ProviderConfig } from "../../src/util/config.js";

const HOST = process.env.SHARING_HOST;
const dav = {
  host: HOST ?? "",
  port: Number(process.env.SHARING_PORT ?? 443),
  secure: process.env.SHARING_SECURE !== "0",
  allowPlaintext: process.env.SHARING_SECURE === "0",
  basePath: "/remote.php/dav/",
};
const provider = { imap: { host: "imap.invalid", port: 993 }, smtp: { host: "smtp.invalid", port: 465 }, sieve: null, carddav: dav, caldav: dav, auth: { mech: ["PLAIN"] } } as unknown as ProviderConfig;
const creds = { mech: "PLAIN" as const, username: "alice", password: process.env.SHARING_PASSWORD ?? "" };
const ctx = { account: { id: 1, username: "alice" } as AccountRow, provider, creds };
const BOB = principalId("principals/users/bob");
const STAFF = principalId("principals/groups/staff");

describe.skipIf(!HOST)("principals of a server that shares", () => {
  beforeEach(() => {
    resetDavFeatures();
    resetPrincipalCache();
    resetCalDavCaches();
    resetCardDavCaches();
  });

  it("says in the DAV header for its home collection that it shares", async () => {
    expect(sharesKnown("caldav", provider.caldav)).toBeNull();
    await new CalDavClient(davOptions(provider.caldav!, creds)).listCalendars();
    expect(sharesKnown("caldav", provider.caldav)).toBe(true);
    expect(await principalTransport({ ...provider, caldav: null }, creds)).not.toBeNull();
    expect(sharesKnown("carddav", provider.carddav)).toBe(true);
  });

  it("finds the other user and the group, and not the user themselves", async () => {
    // ownCloud finds nobody for fewer than two letters.
    expect((await principalQuery({ accountId: "1", filter: { text: "bo" } }, ctx)).ids).toEqual([BOB]);
    expect((await principalQuery({ accountId: "1", filter: { text: "sta", type: "group" } }, ctx)).ids).toContain(STAFF);
    expect((await principalQuery({ accountId: "1", filter: { text: "sta", type: "individual" } }, ctx)).ids).toEqual([]);
    expect((await principalQuery({ accountId: "1", filter: { text: "ali" } }, ctx)).ids).toEqual([]);
    const { list } = await principalGet({ accountId: "1", ids: [BOB, STAFF], properties: ["type"] }, ctx);
    expect(list).toEqual([{ id: BOB, type: "individual" }, { id: STAFF, type: "group" }]);
  });

  it("reads one principal that no search found before", async () => {
    const { list, notFound } = await principalGet({ accountId: "1", ids: ["1", BOB, STAFF, principalId("principals/users/nobody-here")], properties: ["type", "name"] }, ctx);
    expect(list).toEqual([
      expect.objectContaining({ id: "1", type: "individual" }),
      expect.objectContaining({ id: BOB, type: "individual" }),
      expect.objectContaining({ id: STAFF, type: "group" }),
    ]);
    expect(notFound).toEqual([principalId("principals/users/nobody-here")]);
  });

  // The rights Bulwark asks for with "Read" and "Read & write".
  const CALENDAR = {
    read: { mayReadFreeBusy: true, mayReadItems: true, mayWriteAll: false, mayWriteOwn: false, mayUpdatePrivate: false, mayRSVP: false, mayShare: false, mayDelete: false },
    write: { mayReadFreeBusy: true, mayReadItems: true, mayWriteAll: true, mayWriteOwn: true, mayUpdatePrivate: true, mayRSVP: true, mayShare: false, mayDelete: false },
  };
  const BOOK = {
    read: { mayRead: true, mayWrite: false, mayShare: false, mayDelete: false },
    write: { mayRead: true, mayWrite: true, mayShare: false, mayDelete: false },
  };
  type Shared = { id: string; name: string; shareWith: Record<string, object> | null; myRights: { mayShare: boolean; mayWriteAll?: boolean; mayWrite?: boolean } };
  const as = (username: string) => ({ ...ctx, creds: { ...creds, username } }) as unknown as CalendarCtx;
  const kinds = [
    {
      kind: "calendar",
      rights: CALENDAR,
      list: async (user: string) => (await calendarGet({ accountId: "1" }, as(user))).list as unknown as Shared[],
      set: async (id: string, patch: object) => (await calendarSet({ accountId: "1", update: { [id]: patch as Record<string, unknown> } }, as("alice"))).notUpdated?.[id] ?? null,
    },
    {
      kind: "address book",
      rights: BOOK,
      list: async (user: string) => (await addressBookGet({ accountId: "1", ids: null }, as(user) as never)).list as unknown as Shared[],
      set: async (id: string, patch: object) => (await addressBookSet({ accountId: "1", update: { [id]: patch } } as never, as("alice") as never)).notUpdated?.[id] ?? null,
    },
  ];

  it.each(kinds)("shares a $kind, changes the access and takes it back", async ({ rights, list, set }) => {
    const fresh = async (user: string) => {
      resetCalDavCaches();
      resetCardDavCaches();
      return list(user);
    };
    const own = (await fresh("alice")).find((c) => c.myRights.mayShare)!;
    const mine = async () => (await fresh("alice")).find((c) => c.id === own.id)!.shareWith;
    const bobs = async () => (await fresh("bob")).filter((c) => c.name.includes("alice")).map((c) => [c.myRights.mayShare, c.myRights.mayWriteAll ?? c.myRights.mayWrite, c.shareWith]);
    const original = own.shareWith;
    try {
      expect(await set(own.id, { shareWith: null })).toBeNull();
      expect([await mine(), await bobs()]).toEqual([null, []]);

      expect(await set(own.id, { [`shareWith/${BOB}`]: rights.read, [`shareWith/${STAFF}`]: rights.write })).toBeNull();
      expect(await mine()).toMatchObject({ [BOB]: rights.read, [STAFF]: rights.write });
      expect(Object.keys((await mine())!)).toHaveLength(2);
      // What bob has of it is not his to share, and names no one.
      expect((await bobs()).every(([share, , sharees]) => share === false && sharees === null)).toBe(true);
      expect((await bobs()).length).toBeGreaterThan(0);

      expect(await set(own.id, { [`shareWith/${BOB}`]: rights.write, [`shareWith/${STAFF}`]: null })).toBeNull();
      expect(await mine()).toMatchObject({ [BOB]: rights.write });
      expect(Object.keys((await mine())!)).toEqual([BOB]);
      expect(await bobs()).toEqual([[false, true, null]]);

      expect(await set(own.id, { [`shareWith/${BOB}`]: rights.read })).toBeNull();
      expect(await bobs()).toEqual([[false, false, null]]);

      const nobody = principalId("principals/users/nobody-here");
      expect(await set(own.id, { [`shareWith/${nobody}`]: rights.read })).toMatchObject({ type: "invalidProperties", properties: [`shareWith/${nobody}`] });
      expect(await set(own.id, { [`shareWith/${principalId("principals/users/alice")}`]: rights.read })).toMatchObject({ type: "invalidProperties" });
      expect(await set(own.id, { [`shareWith/${BOB}`]: { ...rights.write, mayShare: true } })).toMatchObject({ type: "invalidProperties" });

      expect(await set(own.id, { [`shareWith/${BOB}`]: null })).toBeNull();
      expect([await mine(), await bobs()]).toEqual([null, []]);
    } finally {
      await set(own.id, { shareWith: original });
    }
    expect(await mine()).toEqual(original);
  });
});
