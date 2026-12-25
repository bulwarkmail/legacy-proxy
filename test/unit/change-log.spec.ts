import { afterEach, beforeEach, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Store } from "../../src/state/store.js";

let dir: string;
let store: Store;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "changelog-"));
  store = new Store(dir);
});

afterEach(() => {
  store.db.close();
  rmSync(dir, { recursive: true, force: true });
});

// An IDLE arrival bumps the state without log entries. Before, a log that
// still held an earlier Email/set answered Email/changes with an empty diff
// past the arrival, and a client that trusts it never showed the new mail.
it("cannot replay a period that contains an unlogged state move", () => {
  const s0 = store.recordChanges(1, "email", { created: ["a"] });
  expect(store.entriesSince(1, "email", s0 - 1, s0)).toHaveLength(1);
  const s1 = store.bumpState(1, "email");
  expect(store.entriesSince(1, "email", s0, s1)).toBeNull();
  const s2 = store.recordChanges(1, "email", { created: ["b"] });
  expect(store.entriesSince(1, "email", s0, s2)).toBeNull();
  expect(store.entriesSince(1, "email", s1, s2)).toEqual([{ state: s2, action: "created", id: "b" }]);
});

it("cannot replay a state that lost some of its entries", () => {
  const ids = (from: number) => Array.from({ length: 500 }, (_, i) => `m${from + i}`);
  const s1 = store.recordChanges(1, "email", { updated: ids(0) });
  store.recordChanges(1, "email", { updated: ids(500) });
  const s3 = store.recordChanges(1, "email", { destroyed: ids(1000) });
  expect(store.entriesSince(1, "email", s1 - 1, s3)).toBeNull();
  expect(store.entriesSince(1, "email", s1, s3)).toHaveLength(1000);
});
