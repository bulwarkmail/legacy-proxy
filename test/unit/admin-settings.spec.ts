// The settings file has more than one writer: the command that forgets the
// password, and any other container on the volume.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SettingsFile } from "../../src/admin/settings.js";
import { newServerId, parseServer, toProvider, type NewMailServer } from "../../src/admin/servers.js";
import { Store } from "../../src/state/store.js";

let dir: string;
beforeEach(() => (dir = fs.mkdtempSync(path.join(os.tmpdir(), "legacy-proxy-settings-"))));
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const service = { host: "mail.example.com", port: 993, security: "tls" };
const server = (parseServer({ domains: [], imap: service, smtp: { ...service, port: 465 } }) as { server: NewMailServer }).server;

describe("the settings file", () => {
  it("keeps what another process saved in between, and shows it", () => {
    const a = new SettingsFile(dir);
    const b = new SettingsFile(dir);
    a.update(({ servers }) => ({ servers: { ...servers, a: toProvider(server) } }));
    b.update(({ servers }) => ({ servers: { ...servers, b: toProvider(server) } }));
    b.update(() => ({ adminPassword: "scrypt$x" }));
    a.update(({ servers }) => ({ servers: { ...servers, c: toProvider(server) } }));
    for (const s of [a, b, new SettingsFile(dir)]) {
      expect(Object.keys(s.get().servers)).toEqual(["a", "b", "c"]);
      expect(s.get().adminPassword).toBe("scrypt$x");
    }
    expect(fs.readdirSync(dir)).toEqual(["settings.json"]);
  });

  it("doesn't bring a password back that was removed under it", () => {
    const running = new SettingsFile(dir);
    running.update(() => ({ adminPassword: "scrypt$x" }));
    new SettingsFile(dir).update(() => ({ adminPassword: undefined }));
    running.update(({ servers }) => ({ servers: { ...servers, a: toProvider(server) } }));
    expect(new SettingsFile(dir).get().adminPassword).toBeUndefined();
  });

  // The file server's clock may be hours off, so the file's own time says nothing.
  it("waits for another writer, but not for one that is gone, whatever time the file server puts on the lock", () => {
    const lock = path.join(dir, "settings.json.lock");
    const held = (at: number) => fs.writeFileSync(lock, JSON.stringify({ at, by: "other" }));
    held(Date.now());
    fs.utimesSync(lock, new Date(0), new Date(0));
    expect(() => new SettingsFile(dir).update(() => ({ adminPassword: "x" }))).toThrow(/held by another process/);
    expect(fs.existsSync(lock)).toBe(true);
    held(Date.now() - 60_000);
    fs.utimesSync(lock, new Date(Date.now() + 86_400_000), new Date(Date.now() + 86_400_000));
    expect(new SettingsFile(dir).update(() => ({ adminPassword: "x" }))).toBe(true);
    // Left empty by a crash.
    fs.writeFileSync(lock, "");
    expect(new SettingsFile(dir).update(() => ({ adminPassword: "y" }))).toBe(true);
    expect(fs.readdirSync(dir)).toEqual(["settings.json"]);
  });

  it("keeps the settings in memory when the file goes away, and writes them all with the next change", () => {
    const s = new SettingsFile(dir);
    s.update(() => ({ adminPassword: "scrypt$x", servers: { a: toProvider(server) } }));
    fs.rmSync(s.file);
    expect(s.problem()).toBe("missing");
    expect(Object.keys(s.get().servers)).toEqual(["a"]);
    expect(s.get().adminPassword).toBe("scrypt$x");
    s.update(({ servers }) => ({ servers: { ...servers, b: toProvider(server) } }));
    expect(s.problem()).toBeNull();
    const again = new SettingsFile(dir).get();
    expect([Object.keys(again.servers), again.adminPassword]).toEqual([["a", "b"], "scrypt$x"]);
  });

  it("forgets the password in memory when the reset command finds no file, and keeps the servers", () => {
    const running = new SettingsFile(dir);
    running.update(() => ({ adminPassword: "scrypt$x", servers: { a: toProvider(server) } }));
    fs.rmSync(running.file);
    expect(running.get().adminPassword).toBe("scrypt$x");
    new SettingsFile(dir).forgetPassword(); // admin/reset-password.ts
    expect(running.get().adminPassword).toBeUndefined();
    expect(running.problem()).toBeNull();
    // Written again, so the restart that gives the setup code has them too.
    for (const s of [running, new SettingsFile(dir)]) expect(s.get()).toEqual({ version: 1, servers: { a: toProvider(server) } });
  });

  it("goes on with the last good settings when the file breaks", () => {
    const s = new SettingsFile(dir);
    s.update(() => ({ servers: { a: toProvider(server) } }));
    for (const content of ["", "{"]) {
      fs.writeFileSync(s.file, content);
      expect(s.problem()).toBe("broken");
      expect(Object.keys(s.get().servers)).toEqual(["a"]);
    }
    expect(() => s.update(() => ({ servers: {} }))).toThrow(/can't be used/);
    expect(fs.readFileSync(s.file, "utf8")).toBe("{");
  });
});

describe("accounts whose mail server is gone", () => {
  const DAY = 24 * 60 * 60_000;
  const account = (store: Store, kind: string) =>
    store.upsertAccount({ slug: `${kind}:anna`, kind, host: "h", username: "anna", vault: Buffer.from("x") });

  const sweep = (store: Store, configured: string[], now: number, mayDelete = true) =>
    store.sweepOrphans((kind) => configured.includes(kind), { keepMs: 30 * DAY, gapMs: 2 * DAY, mayDelete, now });
  /** A proxy that runs from day `from` to day `to`. */
  const run = (store: Store, configured: string[], from: number, to: number) => {
    let last: ReturnType<typeof sweep> = [];
    for (let day = from; day <= to; day++) last = sweep(store, configured, day * DAY);
    return last;
  };

  it("are deleted a month after it went missing, not before, and not when it came back", () => {
    const store = new Store(dir);
    account(store, "old");
    account(store, "kept");
    expect(sweep(store, ["kept"], 0)).toEqual([{ kind: "old", accounts: 1, deleted: false }]);
    run(store, ["kept"], 1, 20);
    expect(run(store, ["kept", "old"], 21, 21)).toEqual([]);
    expect(run(store, ["kept"], 22, 51)[0]).toMatchObject({ deleted: false });
    expect(run(store, ["kept"], 52, 52)[0]).toMatchObject({ kind: "old", deleted: true });
    expect(store.accountCounts()).toMatchObject([{ kind: "kept", accounts: 1 }]);
    store.close();
  });

  it("are not deleted by a start, and get the whole month again after the proxy was off", () => {
    const store = new Store(dir);
    account(store, "old");
    run(store, [], 0, 29);
    expect(sweep(store, [], 30 * DAY, false)[0]).toMatchObject({ deleted: false });
    // Off for three months.
    expect(sweep(store, [], 120 * DAY, false)[0]).toMatchObject({ deleted: false });
    expect(run(store, [], 121, 149)[0]).toMatchObject({ deleted: false });
    // A clock that was wrong for a while doesn't cut it short either.
    expect(sweep(store, [], 100 * DAY)[0]).toMatchObject({ deleted: false });
    expect(run(store, [], 101, 129)[0]).toMatchObject({ deleted: false });
    expect(run(store, [], 130, 130)[0]).toMatchObject({ deleted: true });
    store.close();
  });

  it("keep their name to themselves", () => {
    expect(newServerId(server, (id) => id === "mail-example-com")).not.toBe("mail-example-com");
  });
});
