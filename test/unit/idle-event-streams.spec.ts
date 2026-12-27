// The push IDLE worker and open event streams (#41): an account with no push
// subscription gets its INBOX watched while a client has /jmap/eventsource open,
// so new mail reaches the stream. The worker stays for a grace period after the
// last stream closes, and a reconnect within it reuses the same IMAP login.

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
import { FOLDERS_MS, PushIdleManager } from "../../src/push/idle.js";
import { listMailboxes, resetMailboxListCache } from "../../src/jmap/methods/mailbox.js";
import { EventSourceHub } from "../../src/jmap/eventsource.js";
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

const GRACE_MS = 60_000;

/** Enough of a Fastify reply for the hub. */
function fakeReply() {
  const raw = Object.assign(new EventEmitter(), {
    setHeader() {},
    write() {
      return true;
    },
    end() {
      this.emit("close");
    },
  });
  return { raw } as unknown as import("fastify").FastifyReply & { raw: typeof raw };
}

/** An ImapFlow stand-in that records its `exists` handler and its logout. */
function imapClient() {
  const handlers = new Map<string, (ev: unknown) => void>();
  /** Messages by folder. */
  const folders: Record<string, number> = { INBOX: 1, Lists: 1 };
  return {
    handlers,
    folders,
    list: vi.fn(async () => Object.entries(folders).map(([p, n]) => ({ path: p, name: p, delimiter: "/", flags: new Set<string>(), subscribed: true, status: { messages: n, unseen: 0, uidNext: n + 1, uidValidity: 1n } }))),
    on: vi.fn((event: string, fn: (ev: unknown) => void) => handlers.set(event, fn)),
    mailboxOpen: vi.fn(async () => ({})),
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
  resetMailboxListCache();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "legacy-proxy-idle-streams-"));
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
  for (const each of dirs) {
    try {
      fs.rmSync(each, { recursive: true, force: true });
    } catch {
      /* left for the OS temp cleanup */
    }
  }
});

function setup() {
  const clients: ReturnType<typeof imapClient>[] = [];
  vi.mocked(openImap).mockImplementation(async () => {
    const c = imapClient();
    clients.push(c);
    return c as never;
  });
  const hub = new EventSourceHub();
  const idle = new PushIdleManager(cfg, store, hub, GRACE_MS);
  hub.setStreamsListener(idle.onStreamsChange);
  return { hub, idle, clients };
}

describe("the IDLE worker of an account without a push subscription", () => {
  it("starts while an event stream is open and turns new mail into a state change on it", async () => {
    const { hub, idle, clients } = setup();
    await idle.sync();
    await vi.advanceTimersByTimeAsync(10);
    expect(openImap).not.toHaveBeenCalled();

    const reply = fakeReply();
    const written: string[] = [];
    reply.raw.write = (chunk: string) => {
      written.push(chunk);
      return true;
    };
    hub.add(account, reply, null, { pingSec: 300 });
    store.setStateListener((id, kind) => {
      if (id === account.id && kind === "email") {
        hub.publish(account, { "@type": "StateChange", changed: { [String(id)]: { Email: "s" } } });
      }
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(openImap).toHaveBeenCalledTimes(1);
    expect(clients[0].mailboxOpen).toHaveBeenCalledWith("INBOX");

    clients[0].handlers.get("exists")!({ count: 2, prevCount: 1 });
    expect(written.some((w) => w.startsWith("event: state"))).toBe(true);

    reply.raw.end();
    await idle.closeAll();
  });

  it("waits for new mail from the start, and again after each command", async () => {
    const { hub, idle, clients } = setup();
    const reply = fakeReply();
    hub.add(account, reply, null, { pingSec: 300 });
    await vi.advanceTimersByTimeAsync(10);
    expect(clients[0].idle).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(FOLDERS_MS / 2);
    expect(clients[0].list).toHaveBeenCalledTimes(1);
    expect(clients[0].idle).toHaveBeenCalledTimes(2);
    // The client lists the folders: then a NOOP does for a server that tells of new mail at a command only.
    await vi.advanceTimersByTimeAsync(FOLDERS_MS - 1000);
    await listMailboxes(clients[0] as never, account, store, { force: true });
    await vi.advanceTimersByTimeAsync(1000);
    expect(clients[0].list).toHaveBeenCalledTimes(2);
    expect(clients[0].noop).toHaveBeenCalledTimes(1);
    expect(clients[0].idle).toHaveBeenCalledTimes(3);
    reply.raw.end();
    await vi.advanceTimersByTimeAsync(GRACE_MS);
    await idle.closeAll();
  });

  it("tells of mail in another folder within half a minute, as long as somebody listens", async () => {
    const { hub, idle, clients } = setup();
    const moved: string[] = [];
    store.setStateListener((_id, kind) => moved.push(kind));
    const reply = fakeReply();
    hub.add(account, reply, null, { pingSec: 300 });
    await vi.advanceTimersByTimeAsync(FOLDERS_MS + 10);
    moved.length = 0;
    clients[0].folders.Lists = 2;
    await vi.advanceTimersByTimeAsync(FOLDERS_MS);
    expect(moved.sort()).toEqual(["email", "mailbox"]);
    // Mail in the inbox was told by IDLE already.
    moved.length = 0;
    clients[0].folders.INBOX = 2;
    await vi.advanceTimersByTimeAsync(FOLDERS_MS);
    expect(moved).toEqual([]);
    reply.raw.end();
    await vi.advanceTimersByTimeAsync(10);
    const asked = clients[0].list.mock.calls.length;
    await vi.advanceTimersByTimeAsync(GRACE_MS - 1000);
    expect(clients[0].list).toHaveBeenCalledTimes(asked);
    await idle.closeAll();
  });

  it("lists no folders on a connection that was lost or ended", async () => {
    const { hub, idle, clients } = setup();
    const reply = fakeReply();
    hub.add(account, reply, null, { pingSec: 300 });
    await vi.advanceTimersByTimeAsync(10);
    clients[0].handlers.get("close")!({});
    await vi.advanceTimersByTimeAsync(FOLDERS_MS * 2);
    expect(clients[0].list).not.toHaveBeenCalled();
    // The next connection does it, and once each time.
    expect(clients).toHaveLength(2);
    const asked = clients[1].list.mock.calls.length;
    expect(asked).toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(FOLDERS_MS);
    expect(clients[1].list).toHaveBeenCalledTimes(asked + 1);
    await idle.closeAll();
    await vi.advanceTimersByTimeAsync(FOLDERS_MS * 3);
    expect(clients[1].list).toHaveBeenCalledTimes(asked + 1);
    reply.raw.end();
  });

  it("asks a server less often that takes long over its folders, and goes on when it fails", async () => {
    const { hub, idle, clients } = setup();
    hub.add(account, fakeReply(), null, { pingSec: 300 });
    await vi.advanceTimersByTimeAsync(10);
    const { list } = clients[0];
    const answer = list.getMockImplementation()!;
    list.mockImplementation(async () => (await new Promise((r) => setTimeout(r, 3000)), answer()));
    await vi.advanceTimersByTimeAsync(FOLDERS_MS / 2 + 3000 + 55_000);
    expect(list).toHaveBeenCalledTimes(1);
    list.mockImplementation(async () => { throw new Error("Command failed"); });
    await vi.advanceTimersByTimeAsync(10_000 + FOLDERS_MS);
    expect(list).toHaveBeenCalledTimes(3);
    await idle.closeAll();
  });

  it("stops after the grace period once the last stream closed", async () => {
    const { hub, idle, clients } = setup();
    const a = fakeReply();
    const b = fakeReply();
    hub.add(account, a, null, { pingSec: 300 });
    hub.add(account, b, null, { pingSec: 300 });
    await vi.advanceTimersByTimeAsync(10);
    expect(openImap).toHaveBeenCalledTimes(1);

    a.raw.end();
    b.raw.end();
    await vi.advanceTimersByTimeAsync(GRACE_MS - 1_000);
    expect(clients[0].logout).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(2_000);
    expect(clients[0].logout).toHaveBeenCalledTimes(1);
    await idle.closeAll();
  });

  it("keeps the same IMAP login when the client reconnects within the grace period", async () => {
    const { hub, idle, clients } = setup();
    // closeafter=state: the stream ends after every event and the client opens a new one.
    for (let i = 0; i < 5; i++) {
      const r = fakeReply();
      hub.add(account, r, null, { pingSec: 300, closeAfter: true });
      await vi.advanceTimersByTimeAsync(10);
      r.raw.end();
      await vi.advanceTimersByTimeAsync(GRACE_MS / 2);
    }
    expect(openImap).toHaveBeenCalledTimes(1);
    expect(clients[0].logout).not.toHaveBeenCalled();
    await idle.closeAll();
  });

  it("connects anew for a stream that opens while the old connection is logging out", async () => {
    const { hub, idle, clients } = setup();
    const a = fakeReply();
    hub.add(account, a, null, { pingSec: 300 });
    await vi.advanceTimersByTimeAsync(10);
    // A dead connection: the logout gets no answer for a while.
    let answered!: () => void;
    clients[0].logout.mockImplementation(() => new Promise<void>((resolve) => (answered = resolve)));
    a.raw.end();
    await vi.advanceTimersByTimeAsync(GRACE_MS + 1_000);
    expect(clients[0].logout).toHaveBeenCalledTimes(1);

    const b = fakeReply();
    hub.add(account, b, null, { pingSec: 300 });
    await vi.advanceTimersByTimeAsync(10);
    expect(openImap).toHaveBeenCalledTimes(2);
    answered();
    await vi.advanceTimersByTimeAsync(10);
    expect(clients[1].logout).not.toHaveBeenCalled();

    b.raw.end();
    await idle.closeAll();
  });
});
