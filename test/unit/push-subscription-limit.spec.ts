// An account holds at most 50 push subscriptions. Those that are over, expired
// or never verified, do not count.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { pushSubscriptionSet } from "../../src/jmap/methods/push.js";
import { Store, type AccountRow, type PushSubscriptionRow } from "../../src/state/store.js";

const HOUR = 60 * 60_000;

let dir: string;
let store: Store;
let account: AccountRow;

beforeEach(() => {
  process.env.PUSH_ALLOW_PRIVATE_URLS = "1";
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "lproxy-push-limit-"));
  store = new Store(dir);
  account = store.upsertAccount({ slug: "generic:u", kind: "generic", host: "h", username: "u", vault: Buffer.from("x") });
});

afterEach(() => {
  delete process.env.PUSH_ALLOW_PRIVATE_URLS;
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const add = (id: string, over: Partial<PushSubscriptionRow>, accountId = account.id) =>
  store.insertPushSubscription({
    id,
    accountId,
    deviceClientId: "d",
    url: "http://10.0.0.5:8080/push",
    types: null,
    expires: Date.now() + HOUR,
    verificationCode: null,
    verified: true,
    createdAt: Date.now(),
    lastPushAt: null,
    ...over,
  });
const create = () =>
  pushSubscriptionSet(
    { create: { c: { deviceClientId: "d", url: "http://10.0.0.5:8080/push/new" } } },
    { account, store, dispatcher: { sendVerification: async () => {}, notifySubscriberChange: () => {} } as never },
  );
const ids = (accountId = account.id) => store.listPushSubscriptions(accountId).map((s) => s.id);

it("makes room by removing subscriptions that expired or were never verified", async () => {
  const other = store.upsertAccount({ slug: "generic:v", kind: "generic", host: "h", username: "v", vault: Buffer.from("x") });
  add("other", { expires: Date.now() - HOUR }, other.id);
  for (let i = 0; i < 24; i++) add(`expired-${i}`, { expires: Date.now() - HOUR });
  for (let i = 0; i < 24; i++) add(`unverified-${i}`, { verified: false, createdAt: Date.now() - 48 * HOUR });
  add("waiting", { verified: false, createdAt: Date.now() - HOUR });
  add("lasting", { expires: null, createdAt: Date.now() - 500 * HOUR });
  const res = await create();
  expect(res.notCreated).toBeNull();
  expect(ids().sort()).toEqual(["lasting", "waiting", res.created!.c!.id].sort());
  expect(ids(other.id)).toEqual(["other"]);
});

it("refuses one more than 50 that are in use", async () => {
  for (let i = 0; i < 50; i++) add(`used-${i}`, {});
  expect((await create()).notCreated?.c?.type).toBe("limit");
  expect(ids()).toHaveLength(50);
});

it("sends no more than 50 verifications in ten minutes, however often subscriptions are deleted", async () => {
  let sent = 0;
  const ctx = { account, store, dispatcher: { sendVerification: async () => void sent++, notifySubscriberChange: () => {} } as never };
  const attempt = async () => {
    const res = await pushSubscriptionSet({ create: { c: { deviceClientId: "d", url: "http://10.0.0.5:8080/push/new" } } }, ctx);
    if (res.created) await pushSubscriptionSet({ destroy: [res.created.c!.id as string] }, ctx);
    return res;
  };
  for (let i = 0; i < 50; i++) expect((await attempt()).notCreated).toBeNull();
  expect((await attempt()).notCreated!.c!.type).toBe("rateLimit");
  expect(sent).toBe(50);
  const other = store.upsertAccount({ slug: "generic:v", kind: "generic", host: "h", username: "v", vault: Buffer.from("x") });
  const res = await pushSubscriptionSet({ create: { c: { deviceClientId: "d", url: "http://10.0.0.5:8080/push/new" } } }, { ...ctx, account: other });
  expect(res.notCreated).toBeNull();
});
