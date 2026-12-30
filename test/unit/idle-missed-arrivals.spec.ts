// Mail that lands while no IDLE worker watches INBOX (no event stream open, no
// push subscription) bumps no state. A client that comes back with the Email
// state of its saved list then gets an empty `Email/changes` and keeps that
// list, new mail missing, while the folder counts (read live) already show it.
// The worker therefore compares INBOX with what the previous connection found
// and bumps the states when it moved, or when nothing was seen before.

import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/imap/client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/imap/client.js")>()),
  openImap: vi.fn(),
}));

import { openImap } from "../../src/imap/client.js";
import { Store, type AccountRow } from "../../src/state/store.js";
import { PushIdleManager } from "../../src/push/idle.js";
import { EventSourceHub } from "../../src/jmap/eventsource.js";
import { emailChanges } from "../../src/jmap/methods/email.js";
import { encodeEmailState } from "../../src/state/states.js";
import { sealCredentials, sealPlace } from "../../src/auth/credentials.js";
import type { AppConfig } from "../../src/util/config.js";

const vaultKey = crypto.randomBytes(32);
const cfg = {
  vaultKey,
  defaultProvider: "generic",
  providers: {
    generic: {
      imap: { host: "imap.test", port: 993 },
      smtp: { host: "smtp.test", port: 587 },
      sieve: null,
      carddav: null,
      auth: { mech: ["PLAIN"] },
    },
  },
} as unknown as AppConfig;

interface Inbox {
  uidValidity: bigint;
  uidNext: number;
  highestModseq: bigint;
  exists: number;
}

function imapClient(inbox: Inbox) {
  const handlers = new Map<string, (ev?: unknown) => void>();
  return {
    handlers,
    on: vi.fn((event: string, fn: (ev?: unknown) => void) => handlers.set(event, fn)),
    mailboxOpen: vi.fn(async () => ({ path: "INBOX", ...inbox })),
    noop: vi.fn(async () => {}),
    idle: vi.fn(async () => {}),
    logout: vi.fn(async () => {}),
  };
}

let dir: string;
let store: Store;
let account: AccountRow;
const dirs: string[] = [];

beforeEach(async () => {
  vi.useFakeTimers();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "legacy-proxy-idle-missed-"));
  dirs.push(dir);
  store = new Store(dir);
  const username = "u@test.local";
  account = store.upsertAccount({
    slug: `generic:${username}`,
    kind: "generic",
    host: "imap.test",
    username,
    vault: await sealCredentials(vaultKey, sealPlace.account(`generic:${username}`), { mech: "PLAIN", username, password: "pw" }),
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.mocked(openImap).mockReset();
  store.close();
});
afterAll(() => {
  for (const each of dirs) fs.rmSync(each, { recursive: true, force: true });
});

function setup(inbox: Inbox) {
  const clients: ReturnType<typeof imapClient>[] = [];
  vi.mocked(openImap).mockImplementation(async () => {
    const c = imapClient({ ...inbox });
    clients.push(c);
    return c as never;
  });
  const hub = new EventSourceHub();
  const idle = new PushIdleManager(cfg, store, hub, 60_000);
  hub.setStreamsListener(idle.onStreamsChange);
  return { hub, idle, clients };
}

function openStream(hub: EventSourceHub) {
  const raw = Object.assign(new EventEmitter(), {
    setHeader() {},
    write() {
      return true;
    },
    end() {
      this.emit("close");
    },
  });
  hub.add(account, { raw } as never, null, { pingSec: 300 });
  return raw;
}

const emailState = () => encodeEmailState({ uidvalidity: 0, modseq: store.getState(account.id, "email") });

describe("an IDLE connection that finds INBOX otherwise than the last one left it", () => {
  it("makes Email/changes from a state saved before it answer cannotCalculateChanges", async () => {
    // A list the client saved, with the Email state it was current at.
    store.recordChanges(account.id, "email", { created: ["m1"] });
    const saved = emailState();

    const { hub, idle } = setup({ uidValidity: 7n, uidNext: 12, highestModseq: 40n, exists: 2 });
    const stream = openStream(hub);
    await vi.advanceTimersByTimeAsync(10);

    expect(emailState()).not.toBe(saved);
    await expect(emailChanges({ accountId: String(account.id), sinceState: saved }, { account, store })).rejects.toMatchObject({
      type: "cannotCalculateChanges",
    });

    stream.end();
    await idle.closeAll();
  });

  it("refreshes unread counts on an Inbox flag change without announcing a delivery", async () => {
    const { hub, idle, clients } = setup({ uidValidity: 7n, uidNext: 12, highestModseq: 40n, exists: 2 });
    const stream = openStream(hub);
    await vi.advanceTimersByTimeAsync(10);
    const before = store.getState(account.id, "mailbox");
    const delivered = store.getState(account.id, "email_delivery");
    clients[0]!.handlers.get("flags")!({ flags: new Set(["\\Seen"]) });
    expect(store.getState(account.id, "mailbox")).toBeGreaterThan(before);
    expect(store.getState(account.id, "email_delivery")).toBe(delivered);
    stream.end();
    await idle.closeAll();
  });

  it("bumps again on a reconnect only when INBOX moved in between", async () => {
    const inbox = { uidValidity: 7n, uidNext: 12, highestModseq: 40n, exists: 2 };
    const { hub, idle, clients } = setup(inbox);
    const stream = openStream(hub);
    await vi.advanceTimersByTimeAsync(10);
    const afterFirst = store.getState(account.id, "email");

    // Same INBOX: a reconnect changes nothing.
    clients[0].handlers.get("close")!();
    await vi.advanceTimersByTimeAsync(1_100);
    expect(clients).toHaveLength(2);
    expect(store.getState(account.id, "email")).toBe(afterFirst);

    // Mail arrived while the connection was down.
    vi.mocked(openImap).mockImplementation(async () => {
      const c = imapClient({ ...inbox, uidNext: 13, highestModseq: 41n, exists: 3 });
      clients.push(c);
      return c as never;
    });
    clients[1].handlers.get("close")!();
    await vi.advanceTimersByTimeAsync(1_100);
    expect(clients).toHaveLength(3);
    expect(store.getState(account.id, "email")).toBeGreaterThan(afterFirst);

    stream.end();
    await idle.closeAll();
  });

  it("logs out a connection that can't open INBOX and keeps to one connection after it", async () => {
    const { hub, idle, clients } = setup({ uidValidity: 7n, uidNext: 12, highestModseq: 40n, exists: 2 });
    vi.mocked(openImap).mockImplementationOnce(async () => {
      const c = imapClient({ uidValidity: 7n, uidNext: 12, highestModseq: 40n, exists: 2 });
      c.mailboxOpen.mockRejectedValue(new Error("mailbox is locked"));
      clients.push(c);
      return c as never;
    });
    const stream = openStream(hub);
    await vi.advanceTimersByTimeAsync(1_100);
    expect(clients).toHaveLength(2);
    expect(clients[0].logout).toHaveBeenCalledTimes(1);

    // The first one closes only now.
    clients[0].handlers.get("close")!();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(clients).toHaveLength(2);

    stream.end();
    await idle.closeAll();
  });

  it("reports mail that arrived in between as delivered, also after a restart, and none twice", async () => {
    const inbox = { uidValidity: 7n, uidNext: 12, highestModseq: 40n, exists: 2 };
    const delivered = () => store.getState(account.id, "email_delivery");
    const first = setup(inbox);
    const stream = openStream(first.hub);
    await vi.advanceTimersByTimeAsync(10);
    expect(delivered()).toBe(0);

    // One arrives on the open connection, and the next connection finds it.
    first.clients[0].handlers.get("exists")!({ count: 3, prevCount: 2 });
    expect(delivered()).toBe(1);
    Object.assign(inbox, { uidNext: 13, highestModseq: 41n, exists: 3 });
    first.clients[0].handlers.get("close")!();
    await vi.advanceTimersByTimeAsync(1_100);
    expect(first.clients).toHaveLength(2);
    expect(delivered()).toBe(1);
    stream.end();
    await first.idle.closeAll();

    // Another one arrives while the proxy is down.
    store.close();
    store = new Store(dir);
    const second = setup({ ...inbox, uidNext: 14, highestModseq: 42n, exists: 4 });
    const again = openStream(second.hub);
    await vi.advanceTimersByTimeAsync(10);
    expect(delivered()).toBe(2);
    again.end();
    await second.idle.closeAll();
  });
});
