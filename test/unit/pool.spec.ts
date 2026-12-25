// The pool hands out IMAP connections per (account, role). imapflow serialises
// commands on a socket, so the invariant that matters is that a connection is
// never lent to two callers at once -- and, just as important, that every exit
// path gives it back. A leaked lease wedges the account once the cap is hit.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";

const opened: FakeClient[] = [];

class FakeClient extends EventEmitter {
  usable = true;
  noopCalls = 0;
  loggedOut = false;
  noopShouldFail = false;

  async noop(): Promise<void> {
    this.noopCalls++;
    if (this.noopShouldFail) throw new Error("dead");
  }

  async logout(): Promise<void> {
    this.loggedOut = true;
    this.usable = false;
  }

  close(): void {
    this.usable = false;
  }
}

vi.mock("../../src/imap/client.js", () => ({
  openImap: vi.fn(async () => {
    const c = new FakeClient();
    opened.push(c);
    return c;
  }),
  withMailbox: vi.fn(),
  isCredentialRefusal: (e: unknown) => (e as { authenticationFailed?: boolean } | null)?.authenticationFailed === true,
}));

vi.mock("../../src/auth/storedLogin.js", () => ({
  storedLogin: vi.fn(() => ({
    provider: { imap: { host: "imap.test", port: 993 } },
    creds: { mech: "PLAIN", username: "u", password: "p" },
  })),
}));

const { ImapPool } = await import("../../src/imap/pool.js");
const { openImap } = await import("../../src/imap/client.js");
const { storedLogin } = await import("../../src/auth/storedLogin.js");
import type { AccountRow, Store } from "../../src/state/store.js";
import type { AppConfig } from "../../src/util/config.js";

const account = { id: 1, slug: "test:u", kind: "test", vault: Buffer.alloc(0), cred_gen: 0 } as AccountRow;
const cfg = { vaultKey: Buffer.alloc(32) } as AppConfig;
// The pool reads the account's row as it is now before it dials.
let emailState = 0;
let rows: Record<number, AccountRow> = {};
const store = {
  getState: () => emailState,
  getAccountById: (id: number) => rows[id] ?? { ...account, id },
  noteCredentialRefusal: vi.fn(() => false),
  noteCredentialSuccess: vi.fn(),
} as unknown as Store;

function makePool() {
  return new ImapPool(cfg, store);
}

/** Let queued microtasks settle so parked acquires can make progress. */
const settle = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  opened.length = 0;
  emailState = 0;
  rows = {};
  vi.mocked(store.noteCredentialRefusal).mockClear();
});

describe("ImapPool", () => {
  it("gives concurrent callers distinct connections", async () => {
    const pool = makePool();
    const a = await pool.acquire(account, "interactive");
    const b = await pool.acquire(account, "interactive");

    expect(a.client).not.toBe(b.client);
    expect(opened).toHaveLength(2);
  });

  it("syncs a reused connection with NOOP only once the email state moved", async () => {
    const pool = makePool();
    (await pool.acquire(account, "interactive")).release();
    (await pool.acquire(account, "interactive")).release();
    expect(opened[0]!.noopCalls).toBe(0);

    emailState = 1;
    (await pool.acquire(account, "interactive")).release();
    expect(opened[0]!.noopCalls).toBe(1);
    (await pool.acquire(account, "interactive")).release();
    expect(opened[0]!.noopCalls).toBe(1);
    expect(opened).toHaveLength(1);
  });

  it("reuses a released connection rather than dialing another", async () => {
    const pool = makePool();
    const a = await pool.acquire(account, "interactive");
    a.release();
    const b = await pool.acquire(account, "interactive");

    expect(b.client).toBe(a.client);
    expect(opened).toHaveLength(1);
  });

  it("caps connections per role and parks the overflow until one frees", async () => {
    const pool = makePool();
    const held = [
      await pool.acquire(account, "interactive"),
      await pool.acquire(account, "interactive"),
      await pool.acquire(account, "interactive"),
    ];
    expect(opened).toHaveLength(3);

    let fourth: { client: unknown; release: () => void } | null = null;
    const pending = pool.acquire(account, "interactive").then((l) => (fourth = l));

    await settle();
    expect(fourth).toBeNull();
    expect(opened).toHaveLength(3); // did not exceed the cap

    held[0]!.release();
    await pending;
    expect(fourth).not.toBeNull();
    expect(opened).toHaveLength(3);
  });

  it("keeps interactive and bulk pools separate", async () => {
    const pool = makePool();
    const i = await pool.acquire(account, "interactive");
    const b = await pool.acquire(account, "bulk");

    expect(i.client).not.toBe(b.client);
    expect(opened).toHaveLength(2);
  });

  it("returns the connection when the borrower throws", async () => {
    const pool = makePool();
    await expect(
      pool.withConnection(account, "interactive", async () => {
        throw new Error("handler blew up");
      }),
    ).rejects.toThrow("handler blew up");

    // If the lease had leaked, this would dial a second connection.
    await pool.withConnection(account, "interactive", async () => undefined);
    expect(opened).toHaveLength(1);
  });

  it("ignores a double release instead of freeing someone else's slot", async () => {
    const pool = makePool();
    const a = await pool.acquire(account, "interactive");
    a.release();
    a.release();

    const b = await pool.acquire(account, "interactive");
    const c = await pool.acquire(account, "interactive");
    expect(b.client).not.toBe(c.client);
    expect(opened).toHaveLength(2);
  });

  it("does not hand out a connection that died while idle", async () => {
    const pool = makePool();
    const a = await pool.acquire(account, "interactive");
    a.release();
    (a.client as unknown as FakeClient).usable = false;

    const b = await pool.acquire(account, "interactive");
    expect(b.client).not.toBe(a.client);
    expect(opened).toHaveLength(2);
  });

  it("adopts a probe connection instead of dialing a new one", async () => {
    const pool = makePool();
    const probe = new FakeClient();
    pool.adopt(account, probe as never);

    const lease = await pool.acquire(account, "interactive");
    expect(lease.client).toBe(probe as never);
    expect(opened).toHaveLength(0);
  });

  it("logs out an adopted probe once the role is at its cap", async () => {
    const pool = makePool();
    for (let i = 0; i < 3; i++) await pool.acquire(account, "interactive");

    const probe = new FakeClient();
    pool.adopt(account, probe as never);
    await settle();
    expect(probe.loggedOut).toBe(true);
  });

  it("drops a connection whose NOOP fails and dials a replacement", async () => {
    vi.useFakeTimers();
    try {
      const pool = makePool();
      const a = await pool.acquire(account, "interactive");
      a.release();
      (a.client as unknown as FakeClient).noopShouldFail = true;

      // Push past the NOOP freshness window so the next acquire probes it.
      vi.advanceTimersByTime(60_000);
      const b = await pool.acquire(account, "interactive");

      expect((a.client as unknown as FakeClient).noopCalls).toBe(1);
      expect(b.client).not.toBe(a.client);
    } finally {
      vi.useRealTimers();
    }
  });

  it("closes an account's idle connections when it retires them", async () => {
    const pool = makePool();
    const a = await pool.acquire(account, "interactive");
    const b = await pool.acquire(account, "bulk");
    a.release();
    b.release();
    pool.retire(account.id);
    await settle();
    expect(opened.map((c) => c.loggedOut)).toEqual([true, true]);

    // The next borrower gets a fresh connection, not a retired one.
    const c = await pool.acquire(account, "interactive");
    expect(c.client).not.toBe(a.client);
    expect(opened).toHaveLength(3);
  });

  it("closes a retired connection that was borrowed when its borrower gives it back", async () => {
    const pool = makePool();
    const held = await pool.acquire(account, "interactive");
    pool.retire(account.id);
    await settle();
    expect((held.client as unknown as FakeClient).loggedOut).toBe(false);

    held.release();
    await settle();
    expect((held.client as unknown as FakeClient).loggedOut).toBe(true);
    const next = await pool.acquire(account, "interactive");
    expect(next.client).not.toBe(held.client);
  });

  it("leaves other accounts' connections alone when one retires", async () => {
    const pool = makePool();
    const other = { ...account, id: 2, slug: "test:v" } as AccountRow;
    const mine = await pool.acquire(account, "interactive");
    const theirs = await pool.acquire(other, "interactive");
    mine.release();
    theirs.release();
    pool.retire(account.id);
    await settle();
    expect((theirs.client as unknown as FakeClient).loggedOut).toBe(false);
    expect((await pool.acquire(other, "interactive")).client).toBe(theirs.client);
  });

  it("does not dial once the account's stored credentials are marked refused", async () => {
    rows[1] = { ...account, cred_refused: 1 } as AccountRow;
    const pool = makePool();
    await expect(pool.acquire(account, "interactive")).rejects.toThrow(/refused/);
    expect(opened).toHaveLength(0);
  });

  it("counts a refusal of the stored credentials against the generation it used", async () => {
    rows[1] = { ...account, cred_gen: 4 } as AccountRow;
    const refusal = Object.assign(new Error("Command failed"), { authenticationFailed: true });
    vi.mocked(openImap).mockRejectedValueOnce(refusal);
    const pool = makePool();
    await expect(pool.acquire(account, "interactive")).rejects.toBe(refusal);
    expect(store.noteCredentialRefusal).toHaveBeenCalledWith(1, 4);
  });

  // The dial runs with the login and the server from before the change.
  it("does not keep a connection that was being opened when the account's connections were retired", async () => {
    let connect!: () => void;
    const client = new FakeClient();
    vi.mocked(openImap).mockImplementationOnce(() => new Promise((resolve) => (connect = () => resolve(client as never))));
    const pool = makePool();
    const asked = pool.acquire(account, "interactive");
    await vi.waitFor(() => expect(connect).toBeDefined());
    pool.retire(account.id);
    connect();
    await expect(asked).rejects.toThrow(/changed meanwhile/);
    expect(client.usable).toBe(false);
  });

  it("does not count a connection that failed for another reason", async () => {
    vi.mocked(openImap).mockRejectedValueOnce(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }));
    const pool = makePool();
    await expect(pool.acquire(account, "interactive")).rejects.toThrow(/ECONNREFUSED/);
    expect(store.noteCredentialRefusal).not.toHaveBeenCalled();
  });

  it("dials with the credentials the row holds now, not the ones the request started with", async () => {
    rows[1] = { ...account, vault: Buffer.from("current") } as AccountRow;
    const pool = makePool();
    await pool.acquire({ ...account, vault: Buffer.from("stale") } as AccountRow, "interactive");
    expect(vi.mocked(storedLogin).mock.lastCall?.[1].vault).toEqual(Buffer.from("current"));
  });

  it("frees a parked caller when a held connection closes", async () => {
    const pool = makePool();
    const held = [
      await pool.acquire(account, "interactive"),
      await pool.acquire(account, "interactive"),
      await pool.acquire(account, "interactive"),
    ];

    let got = false;
    const pending = pool.acquire(account, "interactive").then(() => (got = true));
    await settle();
    expect(got).toBe(false);

    // The socket dies underneath its borrower rather than being released.
    const dead = held[1]!.client as unknown as FakeClient;
    dead.usable = false;
    dead.emit("close");

    await pending;
    expect(got).toBe(true);
  });
});

describe("ImapPool under a burst", () => {
  it("counts a dial in flight against an adopted probe", async () => {
    const pool = makePool();
    const dials = Promise.all([
      pool.acquire(account, "interactive"),
      pool.acquire(account, "interactive"),
      pool.acquire(account, "interactive"),
    ]);
    const probe = new FakeClient();
    pool.adopt(account, probe as never);
    await dials;
    await settle();

    expect(opened).toHaveLength(3);
    expect(probe.loggedOut).toBe(true);
  });
});

describe("ImapPool idle reaper", () => {
  it("logs out a free connection left alone past the idle limit", async () => {
    vi.useFakeTimers();
    try {
      const pool = makePool();
      const a = await pool.acquire(account, "interactive");
      a.release();

      vi.advanceTimersByTime(4 * 60_000);
      pool.reapIdle();
      expect((a.client as unknown as FakeClient).loggedOut).toBe(false);

      vi.advanceTimersByTime(2 * 60_000);
      pool.reapIdle();
      expect((a.client as unknown as FakeClient).loggedOut).toBe(true);

      // Gone from the pool: the next borrower dials afresh.
      const b = await pool.acquire(account, "interactive");
      expect(b.client).not.toBe(a.client);
      expect(opened).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves a borrowed connection alone however old it is", async () => {
    vi.useFakeTimers();
    try {
      const pool = makePool();
      const a = await pool.acquire(account, "interactive");

      vi.advanceTimersByTime(60 * 60_000);
      pool.reapIdle();
      expect((a.client as unknown as FakeClient).loggedOut).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("runs on its own timer", async () => {
    vi.useFakeTimers();
    try {
      const pool = makePool();
      const a = await pool.acquire(account, "interactive");
      a.release();

      vi.advanceTimersByTime(7 * 60_000);
      expect((a.client as unknown as FakeClient).loggedOut).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
