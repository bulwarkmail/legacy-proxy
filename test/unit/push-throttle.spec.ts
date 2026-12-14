import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Store, type AccountRow, type PushSubscriptionRow } from "../../src/state/store.js";
import { EventSourceHub } from "../../src/jmap/eventsource.js";

const relay = vi.hoisted(() => ({
  answers: [] as { status: number; retryAfter?: string }[],
  posts: [] as { kind: string; body: any }[],
}));

vi.mock("../../src/util/pushTarget.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/util/pushTarget.js")>();
  return {
    ...actual,
    postPush: async (_url: string, init: { headers: Record<string, string>; body: string }) => {
      relay.posts.push({ kind: init.headers["x-push-type"], body: JSON.parse(init.body) });
      const a = relay.answers.shift() ?? { status: 200 };
      return { status: a.status, ok: a.status >= 200 && a.status < 300, ...(a.retryAfter ? { retryAfter: a.retryAfter } : {}) };
    },
  };
});

const { PushDispatcher } = await import("../../src/push/dispatcher.js");

let dir: string;
let store: Store;
let account: AccountRow;
let dispatcher: InstanceType<typeof PushDispatcher>;

const SUB: Omit<PushSubscriptionRow, "accountId"> = {
  id: "sub-1",
  deviceClientId: null,
  url: "https://relay.example.test/push/device",
  types: null,
  expires: null,
  verificationCode: "code",
  verified: true,
  createdAt: Date.now(),
  lastPushAt: null,
};

beforeEach(() => {
  vi.useFakeTimers();
  relay.answers.length = 0;
  relay.posts.length = 0;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "lproxy-throttle-"));
  store = new Store(dir);
  account = store.upsertAccount({ slug: "generic:u", kind: "generic", host: "h", username: "u", vault: Buffer.from("x") });
  store.insertPushSubscription({ ...SUB, accountId: account.id });
  dispatcher = new PushDispatcher(store, new EventSourceHub(), () => account);
});

afterEach(() => {
  (dispatcher as { close?: () => void }).close?.();
  vi.useRealTimers();
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** One state change, flushed past the coalesce window. */
async function bump(kind = "email") {
  dispatcher.onBump(account.id, kind, 0);
  await vi.advanceTimersByTimeAsync(200);
}

describe("a relay that answers 429", () => {
  it("keeps the subscription however often it answers 429", async () => {
    relay.answers.push(...Array.from({ length: 20 }, () => ({ status: 429 })));
    for (let i = 0; i < 20; i++) {
      await bump();
      await vi.advanceTimersByTimeAsync(11 * 60_000);
    }
    expect(relay.posts.length).toBeGreaterThanOrEqual(10);
    expect(store.getPushSubscription("sub-1", account.id)).not.toBeNull();
  });

  it("still destroys it after repeated 500s", async () => {
    relay.answers.push(...Array.from({ length: 8 }, () => ({ status: 500 })));
    for (let i = 0; i < 8; i++) await bump();
    expect(store.getPushSubscription("sub-1", account.id)).toBeNull();
  });

  it("waits for Retry-After and then sends one StateChange for what changed meanwhile", async () => {
    relay.answers.push({ status: 429, retryAfter: "30" });
    await bump("email");
    expect(relay.posts).toHaveLength(1);

    await bump("mailbox");
    await bump("email");
    await vi.advanceTimersByTimeAsync(25_000);
    expect(relay.posts, "pushed before the relay's Retry-After").toHaveLength(1);

    await vi.advanceTimersByTimeAsync(6_000);
    expect(relay.posts).toHaveLength(2);
    const changed = relay.posts[1].body.changed[String(account.id)];
    expect(Object.keys(changed).sort()).toEqual(["Email", "Mailbox", "Thread"]);

    // Back to normal after a delivery went through.
    await bump("email");
    expect(relay.posts).toHaveLength(3);
  });

  it("sends the verification again after a 503", async () => {
    relay.answers.push({ status: 503 });
    const unverified = { ...SUB, id: "sub-2", verified: false, accountId: account.id };
    store.insertPushSubscription(unverified);
    await dispatcher.sendVerification(unverified);
    expect(relay.posts.map((p) => p.kind)).toEqual(["PushVerification"]);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(relay.posts.map((p) => p.kind)).toEqual(["PushVerification", "PushVerification"]);
  });
});
