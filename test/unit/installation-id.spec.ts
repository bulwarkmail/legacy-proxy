// Account ids are numbers that start at 1 in every data folder. The id of the
// installation in the session tells a client which folder they are from.

import { afterEach, expect, it } from "vitest";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { INSTALLATION_CAPABILITY } from "../../src/jmap/capabilities.js";
import { buildSession, sessionState } from "../../src/jmap/session.js";
import { Store, type AccountRow } from "../../src/state/store.js";
import type { AppConfig } from "../../src/util/config.js";

const dirs: string[] = [];
const stores: Store[] = [];
const newDir = () => (dirs.push(mkdtempSync(path.join(tmpdir(), "install-"))), dirs.at(-1)!);
const open = (dir: string) => (stores.push(new Store(dir)), stores.at(-1)!);
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

it("is made once, and is the same after a restart, in a copy of the folder and for two proxies on it", () => {
  const dir = newDir();
  const first = open(dir);
  expect(first.installationId).toMatch(/^[0-9a-f-]{36}$/);
  expect(open(dir).installationId).toBe(first.installationId);
  first.db.pragma("wal_checkpoint(TRUNCATE)");
  const copy = newDir();
  cpSync(dir, copy, { recursive: true });
  expect(open(copy).installationId).toBe(first.installationId);
});

it("is another one in a new folder, and made for one from before", () => {
  const old = newDir();
  const store = open(old);
  const { installationId } = store;
  expect(open(newDir()).installationId).not.toBe(installationId);
  store.db.exec("DELETE FROM meta WHERE key = 'installation_id'");
  const later = open(old);
  expect(later.installationId).toMatch(/^[0-9a-f-]{36}$/);
  expect(later.installationId).not.toBe(installationId);
});

it("is in the session, whose state differs from the one for another folder", () => {
  const cfg = { publicUrl: "http://localhost", limits: {} } as AppConfig;
  const account = { id: 1, username: "bob@x.io" } as AccountRow;
  const [a, b] = ["0a1b2c3d-one", "9f8e7d6c-two"].map((id) => buildSession(cfg, id, account));
  expect(a!.capabilities[INSTALLATION_CAPABILITY]).toEqual({ id: "0a1b2c3d-one" });
  expect(a!.state).not.toBe(b!.state);
  expect(a!.state).toBe(sessionState("0a1b2c3d-one", account));
});
