// The keys the proxy makes for itself: once, readable by its user only, and
// never next to a database that was sealed with another one.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Store } from "../../src/state/store.js";
import { SettingsFile } from "../../src/admin/settings.js";
import { createPrivateFile, loadKeys } from "../../src/util/keys.js";
import { log } from "../../src/util/log.js";

const dirs: string[] = [];
const tempDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "legacy-proxy-keys-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("loadKeys", () => {
  it("makes both keys once and keeps them, readable by their owner only", () => {
    const dir = tempDir();
    const first = loadKeys(dir, {});
    expect(first.vaultKey).toHaveLength(32);
    expect(first.vaultKey.equals(first.sessionHmacKey)).toBe(false);
    expect(loadKeys(dir, {})).toEqual(first);
    expect(fs.readdirSync(dir).sort()).toEqual(["session.key", "vault.key"]);
    if (process.platform !== "win32") {
      for (const name of ["vault.key", "session.key"]) expect(fs.statSync(path.join(dir, name)).mode & 0o777).toBe(0o600);
    }
  });

  it("takes the environment's keys first and writes none then; an empty value counts as unset", () => {
    const dir = tempDir();
    const key = crypto.randomBytes(32);
    expect(loadKeys(dir, { VAULT_KEY: key.toString("base64"), SESSION_HMAC_KEY: key.toString("base64") }).vaultKey).toEqual(key);
    expect(fs.readdirSync(dir)).toEqual([]);
    loadKeys(dir, { VAULT_KEY: "", SESSION_HMAC_KEY: "" });
    expect(fs.readdirSync(dir)).toHaveLength(2);
  });

  it.each(["proxy.db", "gmail.sqlite3"])("refuses to make a vault key next to an existing %s, and changes nothing", (name) => {
    const dir = tempDir();
    if (name === "proxy.db") new Store(dir, crypto.randomBytes(32)).close();
    else fs.writeFileSync(path.join(dir, name), "x");
    const before = fs.readdirSync(dir).sort();
    expect(() => loadKeys(dir, { VAULT_KEY: "", SESSION_HMAC_KEY: crypto.randomBytes(32).toString("base64") })).toThrow(/VAULT_KEY is not set.*No key was created/s);
    expect(fs.readdirSync(dir).sort()).toEqual(before);
  });

  it("refuses a damaged key file instead of replacing it", () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, "vault.key"), "short\n");
    expect(() => loadKeys(dir, {})).toThrow(/vault\.key must be base64 of 32 bytes/);
    expect(fs.readFileSync(path.join(dir, "vault.key"), "utf8")).toBe("short\n");
  });

  it("says it when a new session key signs people out", () => {
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    const dir = tempDir();
    const VAULT_KEY = crypto.randomBytes(32).toString("base64");
    loadKeys(dir, { VAULT_KEY });
    expect(warn).not.toHaveBeenCalled();
    fs.rmSync(path.join(dir, "session.key"));
    new Store(dir, Buffer.from(VAULT_KEY, "base64")).close();
    loadKeys(dir, { VAULT_KEY });
    expect(warn.mock.calls.flat().join(" ")).toMatch(/SESSION_HMAC_KEY is not set.*sign in again/);
    warn.mockRestore();
  });

  it.skipIf(process.platform === "win32")("takes other users' rights from the keys and the settings at every start", () => {
    const dir = tempDir();
    loadKeys(dir, {});
    new SettingsFile(dir).update(() => ({ servers: {} }));
    const files = ["vault.key", "session.key", "settings.json"].map((name) => path.join(dir, name));
    for (const file of files) fs.chmodSync(file, 0o644);
    loadKeys(dir, {});
    new SettingsFile(dir);
    for (const file of files) expect(fs.statSync(file).mode & 0o777, file).toBe(0o600);
  });

  // A volume without hard links, and another start that is a moment faster.
  it("never overwrites a key made meanwhile where hard links don't work", () => {
    const file = path.join(tempDir(), "vault.key");
    const link = vi.spyOn(fs, "linkSync").mockImplementation(() => {
      throw Object.assign(new Error("not permitted"), { code: "EPERM" });
    });
    expect(createPrivateFile(file, "mine")).toBe(true);
    fs.rmSync(file);
    const copy = fs.copyFileSync;
    const slow = vi.spyOn(fs, "copyFileSync").mockImplementation((...args) => {
      fs.writeFileSync(file, "theirs");
      return copy(...args);
    });
    const exists = vi.spyOn(fs, "existsSync").mockReturnValue(false);
    const rename = vi.spyOn(fs, "renameSync");
    expect(createPrivateFile(file, "mine")).toBe(false);
    expect(rename).not.toHaveBeenCalled();
    for (const spy of [link, slow, exists, rename]) spy.mockRestore();
    expect(fs.readFileSync(file, "utf8")).toBe("theirs");
    expect(fs.readdirSync(path.dirname(file))).toEqual(["vault.key"]);
  });

  it("never overwrites a file another start made first", () => {
    const file = path.join(tempDir(), "vault.key");
    expect(createPrivateFile(file, "a")).toBe(true);
    expect(createPrivateFile(file, "b")).toBe(false);
    expect(fs.readFileSync(file, "utf8")).toBe("a");
    expect(fs.readdirSync(path.dirname(file))).toEqual(["vault.key"]);
  });
});
