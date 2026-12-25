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

  it("waits for another writer, but not for one that is gone", () => {
    const lock = path.join(dir, "settings.json.lock");
    fs.writeFileSync(lock, "");
    expect(() => new SettingsFile(dir).update(() => ({ adminPassword: "x" }))).toThrow(/held by another process/);
    fs.utimesSync(lock, new Date(0), new Date(0));
    expect(new SettingsFile(dir).update(() => ({ adminPassword: "x" }))).toBe(true);
  });

  it("goes on with the last good settings when the file breaks", () => {
    const s = new SettingsFile(dir);
    s.update(() => ({ servers: { a: toProvider(server) } }));
    fs.writeFileSync(s.file, "{");
    expect(Object.keys(s.get().servers)).toEqual(["a"]);
    expect(() => s.update(() => ({ servers: {} }))).toThrow(/can't be used/);
    expect(fs.readFileSync(s.file, "utf8")).toBe("{");
  });
});

describe("accounts whose mail server is gone", () => {
  const DAY = 24 * 60 * 60_000;
  const account = (store: Store, kind: string) =>
    store.upsertAccount({ slug: `${kind}:anna`, kind, host: "h", username: "anna", vault: Buffer.from("x") });

  it("are deleted a month after it went missing, not before, and not when it came back", () => {
    const store = new Store(dir);
    account(store, "old");
    account(store, "kept");
    const has = (...kinds: string[]) => (kind: string) => kinds.includes(kind);
    expect(store.deleteOrphans(has("kept"), 30 * DAY, 0)).toEqual([{ kind: "old", accounts: 1, deleted: false }]);
    expect(store.deleteOrphans(has("kept", "old"), 30 * DAY, 20 * DAY)).toEqual([]);
    expect(store.deleteOrphans(has("kept"), 30 * DAY, 31 * DAY)[0]).toMatchObject({ deleted: false });
    expect(store.deleteOrphans(has("kept"), 30 * DAY, 60 * DAY)[0]).toMatchObject({ deleted: false });
    expect(store.deleteOrphans(has("kept"), 30 * DAY, 61 * DAY)[0]).toMatchObject({ kind: "old", deleted: true });
    expect(store.accountCounts()).toEqual([{ kind: "kept", accounts: 1 }]);
    store.close();
  });

  it("keep their name to themselves", () => {
    expect(newServerId(server, (id) => id === "mail-example-com")).not.toBe("mail-example-com");
  });
});
