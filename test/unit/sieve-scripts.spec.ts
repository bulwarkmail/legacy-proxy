// SieveScript/* (RFC 9661) and the responder's script, against the
// in-memory ManageSieve server of fake-sieve.ts, playing a server without
// `include`. sieve-master.spec.ts has the server that offers it.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SieveClient } from "../../src/sieve/client.js";
import { FakeSieve } from "./fake-sieve.js";
import {
  fetchScriptBlob,
  scriptNameFromBlobId,
  sieveScriptChanges,
  sieveScriptGet,
  sieveScriptQuery,
  sieveScriptSet,
  sieveScriptValidate,
  type SieveCtx,
} from "../../src/jmap/methods/sieve.js";
import { resetVacationCache, vacationGet, vacationSet } from "../../src/jmap/methods/vacation.js";
import { pushSubscriptionSet } from "../../src/jmap/methods/push.js";
import { buildSession } from "../../src/jmap/session.js";
import { PushDispatcher } from "../../src/push/dispatcher.js";
import { Store } from "../../src/state/store.js";
import type { AppConfig, ProviderConfig } from "../../src/util/config.js";

const FILTERS = 'require ["fileinto"]; if header :contains "subject" "invoice" { fileinto "Invoices"; }';
const fake = new FakeSieve();
let dir: string;
let store: Store;
let ctx: SieveCtx;
let accountId: string;

function upload(body: string): string {
  const id = `U${Math.random().toString(16).slice(2)}`;
  store.putUpload({ id, accountId: ctx.account.id, ctype: "application/sieve", body: Buffer.from(body) });
  return id;
}

async function scripts() {
  return (await sieveScriptGet({ accountId, ids: null }, ctx)).list as { id: string; name: string; blobId: string; isActive: boolean }[];
}

async function idOf(name: string): Promise<string> {
  return (await scripts()).find((s) => s.name === name)!.id;
}

const set = (args: Omit<Parameters<typeof sieveScriptSet>[0], "accountId">) => sieveScriptSet({ accountId, ...args }, ctx);

beforeAll(() => fake.listen());
afterAll(() => fake.close());
beforeEach(() => {
  fake.scripts.clear();
  fake.active = null;
  fake.extensions = "fileinto vacation imap4flags";
  fake.version = true;
  fake.answers.clear();
  fake.literalNames = false;
  fake.activeAtom = "ACTIVE";
  fake.commands = [];
  fake.logins = 0;
  resetVacationCache();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "lproxy-sieve-scripts-"));
  store = new Store(dir);
  const account = store.upsertAccount({ slug: "generic:u", kind: "generic", host: "h", username: "u", vault: Buffer.from("x") });
  accountId = String(account.id);
  const provider = {
    imap: { host: "h", port: 993 },
    smtp: { host: "h", port: 465 },
    sieve: { host: "127.0.0.1", port: fake.port, allowPlaintext: true },
    carddav: null,
    auth: { mech: ["PLAIN"] },
  } as unknown as ProviderConfig;
  ctx = { account, provider, creds: { mech: "PLAIN", username: "u", password: "p" }, store };
});
afterEach(() => {
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("ManageSieve client", () => {
  it("reads the greeting's capabilities and folds a NO literal into the error", async () => {
    fake.extensions = "fileinto vacation include imap4flags";
    const c = new SieveClient({ ...ctx.provider.sieve!, creds: ctx.creds });
    await c.connect();
    expect(c.serverCapabilities()).toEqual({
      implementation: "FakeSieve 1.0",
      extensions: ["fileinto", "vacation", "include", "imap4flags"],
      notify: ["mailto"],
      maxRedirects: 4,
    });
    expect(c.supportsRename()).toBe(true);
    await expect(c.checkScript("bogus;")).rejects.toThrow(/unknown command 'bogus'/);
    await c.checkScript(FILTERS);
    await c.logout();
  });

  it("reads a script name sent as a literal, and the flag of the active one after it", async () => {
    fake.literalNames = true;
    fake.scripts.set("plain", "keep;");
    fake.scripts.set('my"rules', "keep;");
    fake.active = 'my"rules';
    const c = new SieveClient({ ...ctx.provider.sieve!, creds: ctx.creds });
    await c.connect();
    expect(await c.listScripts()).toEqual([
      { name: "plain", active: false },
      { name: 'my"rules', active: true },
    ]);
    await c.logout();
  });

  it("reads the active flag in lowercase", async () => {
    fake.activeAtom = "active";
    fake.scripts.set("plain", "keep;");
    fake.active = "plain";
    const c = new SieveClient({ ...ctx.provider.sieve!, creds: ctx.creds });
    await c.connect();
    expect(await c.listScripts()).toEqual([{ name: "plain", active: true }]);
    await c.logout();
  });

  it("leaves no connection open when the server refuses the login", async () => {
    const c = new SieveClient({ ...ctx.provider.sieve!, creds: { ...ctx.creds, password: "wrong" } });
    await expect(c.connect()).rejects.toThrow(/AUTH failed/);
    await vi.waitFor(() => expect(fake.connections).toBe(0));
  });

  it("reads the capabilities without logging in", async () => {
    fake.extensions = "fileinto vacation include imap4flags";
    const c = new SieveClient({ ...ctx.provider.sieve! });
    await c.greet();
    expect(c.serverCapabilities().extensions).toContain("include");
    await c.logout();
    expect(fake.logins).toBe(0);
  });
});

describe("SieveScript/get", () => {
  it("lists every script, the responder's included, with ids that stay and blobIds that follow the content", async () => {
    fake.scripts.set("filters", FILTERS);
    fake.scripts.set("vacation", 'require ["vacation"];\n# bulwark-vacation: disabled\n');
    fake.active = "filters";
    const first = await scripts();
    expect(first.map((s) => [s.name, s.isActive])).toEqual([
      ["filters", true],
      ["vacation", false],
    ]);
    fake.scripts.set("filters", `${FILTERS}\n`);
    const second = await scripts();
    expect(second[0]!.id).toBe(first[0]!.id);
    expect(second[0]!.blobId).not.toBe(first[0]!.blobId);
  });

  it("returns only the properties asked for, and the id", async () => {
    fake.scripts.set("filters", FILTERS);
    const res = await sieveScriptGet({ accountId, ids: null, properties: ["name"] }, ctx);
    expect(Object.keys(res.list[0]!).sort()).toEqual(["id", "name"]);
  });

  it("serves a script's body by its blobId, live from the server", async () => {
    fake.scripts.set("filters", FILTERS);
    const [s] = await scripts();
    expect(scriptNameFromBlobId(store, ctx.account.id, s!.blobId)).toBe("filters");
    expect(await fetchScriptBlob(ctx, s!.blobId)).toBe(FILTERS);
    expect(scriptNameFromBlobId(store, ctx.account.id, "Snobody.abc")).toBeNull();
    expect(await fetchScriptBlob(ctx, "Snobody.abc")).toBeNull();
  });

  it("stops serving a blobId once the script has another body", async () => {
    fake.scripts.set("filters", "keep;");
    const [before] = await scripts();
    fake.scripts.set("filters", "discard;");
    expect(await fetchScriptBlob(ctx, before!.blobId)).toBeNull();
    const [after] = await scripts();
    expect(after!.blobId).not.toBe(before!.blobId);
    expect(await fetchScriptBlob(ctx, after!.blobId)).toBe("discard;");
  });

  it("reads no script body when the blobId is not asked for", async () => {
    fake.scripts.set("filters", FILTERS);
    fake.scripts.set("other", FILTERS);
    await sieveScriptGet({ accountId, ids: null, properties: ["name", "isActive"] }, ctx);
    await sieveScriptQuery({ accountId }, ctx);
    expect(fake.commands).not.toContain("GETSCRIPT");
  });

  it("lists a script the server will not give, with the blobId of an empty body", async () => {
    fake.scripts.set("filters", FILTERS);
    fake.answers.set("GETSCRIPT", 'NO "Cannot read the script"\r\n');
    const [s] = await scripts();
    expect(s).toMatchObject({ name: "filters" });
    expect(await fetchScriptBlob(ctx, s!.blobId)).toBe("");
  });

  it("forgets an account's script ids with the account", async () => {
    fake.scripts.set("filters", FILTERS);
    const [s] = await scripts();
    store.prep("DELETE FROM account WHERE id = ?").run(ctx.account.id);
    expect(scriptNameFromBlobId(store, ctx.account.id, s!.blobId)).toBeNull();
  });
});

describe("SieveScript state", () => {
  it("refuses a set whose ifInState is not the current state, and moves the state with a write", async () => {
    const { state } = await sieveScriptGet({ accountId, ids: null }, ctx);
    await expect(set({ ifInState: "stale", create: { c1: { name: "a", blobId: upload(FILTERS) } } })).rejects.toMatchObject({
      type: "stateMismatch",
    });
    expect(fake.scripts.size).toBe(0);
    const res = await set({ ifInState: state, create: { c1: { name: "a", blobId: upload(FILTERS) } } });
    expect(res.oldState).toBe(state);
    expect(res.newState).not.toBe(state);
    expect((await sieveScriptGet({ accountId, ids: null }, ctx)).state).toBe(res.newState);
  });

  it("leaves the state alone when nothing was written", async () => {
    const res = await set({ create: { c1: { name: "bad\nname", blobId: upload(FILTERS) } } });
    expect(res.newState).toBe(res.oldState);
  });

  it("moves with a VacationResponse/set, which writes a script and may switch the active one", async () => {
    const { state } = await sieveScriptGet({ accountId, ids: null }, ctx);
    await vacationSet({ accountId, update: { singleton: { isEnabled: true, textBody: "Away." } } }, ctx);
    expect(fake.active).toBe("vacation");
    expect((await sieveScriptGet({ accountId, ids: null }, ctx)).state).not.toBe(state);
  });

  it("moves the VacationResponse state when SieveScript/set switches the active script", async () => {
    fake.scripts.set("filters", FILTERS);
    fake.active = "filters";
    await vacationSet({ accountId, update: { singleton: { isEnabled: false, textBody: "Away." } } }, ctx);
    const before = await vacationGet({ accountId }, ctx);
    expect(before.list[0]).toMatchObject({ isEnabled: false });

    await set({ onSuccessActivateScript: await idOf("vacation") });
    const after = await vacationGet({ accountId }, ctx);
    expect(after.list[0]).toMatchObject({ isEnabled: true, textBody: "Away." });
    expect(after.state).not.toBe(before.state);
    expect(fake.active).toBe("vacation");
    expect(fake.scripts.get("vacation")).toMatch(/^vacation :days 1 "Away\."/m);

    // A write that leaves the active script alone leaves the response alone.
    await set({ create: { c1: { name: "other", blobId: upload(FILTERS) } } });
    expect((await vacationGet({ accountId }, ctx)).state).toBe(after.state);
  });

  it("is pushed as SieveScript, a type a subscription may ask for", async () => {
    const published: unknown[] = [];
    const hub = { publish: (_account: unknown, change: unknown) => published.push(change) };
    const dispatcher = new PushDispatcher(store, hub as never, () => ctx.account);
    store.setStateListener((id, kind, state) => dispatcher.onBump(id, kind, state));
    const res = await set({ create: { c1: { name: "a", blobId: upload(FILTERS) } } });
    await dispatcher.flushAll();
    expect(published).toEqual([{ "@type": "StateChange", changed: { [accountId]: { SieveScript: res.newState } } }]);

    process.env.PUSH_ALLOW_PRIVATE_URLS = "1";
    try {
      const sub = await pushSubscriptionSet(
        { create: { c: { deviceClientId: "d", url: "http://10.0.0.5:8080/push/abc", types: ["SieveScript"] } } },
        {
          account: ctx.account,
          store,
          dispatcher: { sendVerification: async () => {}, notifySubscriberChange: () => {} } as never,
        },
      );
      expect(sub.notCreated ?? null).toBeNull();
    } finally {
      delete process.env.PUSH_ALLOW_PRIVATE_URLS;
    }
  });

  it("answers SieveScript/changes with no change for the current state and cannotCalculateChanges for another", async () => {
    const { state } = await sieveScriptGet({ accountId, ids: null }, ctx);
    expect(await sieveScriptChanges({ accountId, sinceState: state }, ctx)).toMatchObject({
      oldState: state,
      newState: state,
      hasMoreChanges: false,
      created: [],
      updated: [],
      destroyed: [],
    });
    await set({ create: { c1: { name: "a", blobId: upload(FILTERS) } } });
    await expect(sieveScriptChanges({ accountId, sinceState: state }, ctx)).rejects.toMatchObject({
      type: "cannotCalculateChanges",
    });
  });
});

describe("SieveScript/set", () => {
  it("creates and activates in one call, reporting both scripts' isActive", async () => {
    fake.scripts.set("old", FILTERS);
    fake.active = "old";
    const oldId = await idOf("old");
    const res = await set({ create: { c1: { name: "filters", blobId: upload(FILTERS) } }, onSuccessActivateScript: "#c1" });
    expect(res.created?.c1).toMatchObject({ name: "filters", isActive: true });
    expect(res.updated).toEqual({ [oldId]: { isActive: false } });
    expect(fake.active).toBe("filters");
    expect(res.newState).not.toBe(res.oldState);
  });

  it("names a script created without a name", async () => {
    const res = await set({ create: { c1: { name: null, blobId: upload(FILTERS) } } });
    expect(res.created?.c1?.name).toBe("script-1");
    expect(fake.scripts.has("script-1")).toBe(true);
  });

  it("refuses the responder's name, a name taken and a control character, without activating anything", async () => {
    fake.scripts.set("filters", FILTERS);
    const filtersId = await idOf("filters");
    const res = await set({
      create: {
        a: { name: "Vacation", blobId: upload(FILTERS) },
        b: { name: "filters", blobId: upload(FILTERS) },
        c: { name: "bad\nname", blobId: upload(FILTERS) },
      },
      onSuccessActivateScript: filtersId,
    });
    expect(res.notCreated?.a?.type).toBe("forbidden");
    expect(res.notCreated?.b).toMatchObject({ type: "alreadyExists", existingId: filtersId });
    expect(res.notCreated?.c?.type).toBe("invalidProperties");
    expect(fake.active).toBeNull();
  });

  it("answers a script the server will not compile with invalidSieve and its message", async () => {
    const res = await set({ create: { c1: { name: "broken", blobId: upload("bogus;") } } });
    expect(res.notCreated?.c1).toMatchObject({ type: "invalidSieve" });
    expect(res.notCreated?.c1?.description).toMatch(/unknown command 'bogus'/);
  });

  it("changes neither the content nor the existence of the responder's script, but activates it", async () => {
    fake.scripts.set("vacation", 'require ["vacation"];\n# bulwark-vacation: enabled\nvacation "away";\n');
    const id = await idOf("vacation");
    const res = await set({ update: { [id]: { blobId: upload(FILTERS) } } });
    expect(res.notUpdated?.[id]?.type).toBe("forbidden");
    const gone = await set({ destroy: [id] });
    expect(gone.notDestroyed?.[id]?.type).toBe("forbidden");
    await set({ onSuccessActivateScript: id });
    expect(fake.active).toBe("vacation");
  });

  it("refuses to destroy the active script with sieveIsActive, and destroys it once deactivated", async () => {
    fake.scripts.set("filters", FILTERS);
    fake.active = "filters";
    const id = await idOf("filters");
    expect((await set({ destroy: [id] })).notDestroyed?.[id]?.type).toBe("sieveIsActive");
    const off = await set({ onSuccessDeactivateScript: true });
    expect(off.updated).toEqual({ [id]: { isActive: false } });
    expect((await set({ destroy: [id] })).destroyed).toEqual([id]);
    expect(fake.scripts.has("filters")).toBe(false);
  });

  it("answers a server's quota refusal with tooLarge or overQuota", async () => {
    fake.answers.set("PUTSCRIPT", 'NO (QUOTA/MAXSIZE) "Script too large"\r\n');
    const big = await set({ create: { c1: { name: "big", blobId: upload(FILTERS) } } });
    expect(big.notCreated?.c1).toMatchObject({ type: "tooLarge", description: "Script too large" });
    fake.answers.set("PUTSCRIPT", 'NO (QUOTA/MAXSCRIPTS) "Too many scripts"\r\n');
    const many = await set({ create: { c1: { name: "many", blobId: upload(FILTERS) } } });
    expect(many.notCreated?.c1?.type).toBe("overQuota");
    fake.answers.set("PUTSCRIPT", 'NO (TRYLATER) "Busy"\r\n');
    const busy = await set({ create: { c1: { name: "busy", blobId: upload(FILTERS) } } });
    expect(busy.notCreated?.c1?.type).toBe("serverFail");
  });

  it("refuses an update to a name taken, an id it does not know and a blob it does not have", async () => {
    fake.scripts.set("a", FILTERS);
    fake.scripts.set("b", FILTERS);
    const a = await idOf("a");
    const b = await idOf("b");
    const res = await set({ update: { [a]: { name: "b" }, Sunknown: { name: "c" } } });
    expect(res.notUpdated?.[a]).toMatchObject({ type: "alreadyExists", existingId: b });
    expect(res.notUpdated?.Sunknown?.type).toBe("notFound");
    const blob = await set({ update: { [a]: { blobId: "Unone" } } });
    expect(blob.notUpdated?.[a]?.type).toBe("blobNotFound");
    expect((await set({ destroy: ["Sunknown"] })).notDestroyed?.Sunknown?.type).toBe("notFound");
    expect([...fake.scripts.keys()]).toEqual(["a", "b"]);
  });

  it("refuses a rename to one of the responder's names", async () => {
    fake.scripts.set("x", "keep;");
    const id = await idOf("x");
    for (const name of ["VACATION", "bulwark-vacation"]) {
      expect((await set({ update: { [id]: { name } } })).notUpdated).toMatchObject({
        [id]: { type: "forbidden", properties: ["name"] },
      });
    }
    expect([...fake.scripts.keys()]).toEqual(["x"]);
  });

  it("takes a script's own blobId, or another script's, as content", async () => {
    fake.scripts.set("filters", "keep;");
    const [s] = await scripts();
    const renamed = await set({ update: { [s!.id]: { name: "rules", blobId: s!.blobId } } });
    expect(renamed.updated).toEqual({ [s!.id]: { blobId: s!.blobId } });
    expect([...fake.scripts]).toEqual([["rules", "keep;"]]);

    const copy = await set({ create: { c1: { name: "copy", blobId: s!.blobId } } });
    expect(copy.created?.c1).toMatchObject({ name: "copy" });
    expect(fake.scripts.get("copy")).toBe("keep;");
    expect((await sieveScriptValidate({ accountId, blobId: s!.blobId }, ctx)).error).toBeNull();
  });

  it("answers blobNotFound for the blobId of a body the script no longer has", async () => {
    fake.scripts.set("filters", "keep;");
    const [s] = await scripts();
    fake.scripts.set("filters", "discard;");
    const res = await set({ create: { c1: { name: "copy", blobId: s!.blobId } } });
    expect(res.notCreated?.c1?.type).toBe("blobNotFound");
  });

  it.each([
    ["with RENAMESCRIPT", true],
    ["on a server without it", false],
  ])("changes the name and the content of an active script together %s", async (_label, version) => {
    fake.version = version;
    fake.scripts.set("a", "keep;");
    fake.active = "a";
    const id = await idOf("a");
    const res = await set({ update: { [id]: { name: "b", blobId: upload("discard;") } } });
    expect(res.notUpdated).toBeNull();
    expect([...fake.scripts]).toEqual([["b", "discard;"]]);
    expect(fake.active).toBe("b");
    expect(await idOf("b")).toBe(id);
  });

  it.each([
    ["the rename is refused", "RENAMESCRIPT", 'NO "Not now"\r\n', "serverFail"],
    ["the content is refused once renamed", "PUTSCRIPT", 'NO (QUOTA/MAXSIZE) "Script too large"\r\n', "tooLarge"],
  ])("changes neither the name nor the content when %s", async (_label, verb, answer, type) => {
    fake.scripts.set("a", "keep;");
    const id = await idOf("a");
    fake.answers.set(verb, answer);
    const res = await set({ update: { [id]: { name: "b", blobId: upload("discard;") } } });
    expect(res.notUpdated?.[id]?.type).toBe(type);
    expect([...fake.scripts]).toEqual([["a", "keep;"]]);
    fake.answers.clear();
    expect(await idOf("a")).toBe(id);
  });

  it("keeps the name when the new content does not compile", async () => {
    fake.scripts.set("a", "keep;");
    const id = await idOf("a");
    const res = await set({ update: { [id]: { name: "b", blobId: upload("bogus;") } } });
    expect(res.notUpdated?.[id]).toMatchObject({ type: "invalidSieve" });
    expect([...fake.scripts]).toEqual([["a", "keep;"]]);
    expect(fake.commands).not.toContain("RENAMESCRIPT");
  });

  it("removes its copy when a rename without RENAMESCRIPT cannot be finished", async () => {
    fake.version = false;
    fake.scripts.set("a", "keep;");
    fake.active = "a";
    const id = await idOf("a");
    fake.answers.set("SETACTIVE", 'NO "Not now"\r\n');
    const res = await set({ update: { [id]: { name: "b" } } });
    expect(res.notUpdated?.[id]?.type).toBe("serverFail");
    expect([...fake.scripts.keys()]).toEqual(["a"]);
    expect(fake.active).toBe("a");
  });

  it("tells a name the server will not have and a failure to store from a script that does not compile", async () => {
    fake.answers.set("PUTSCRIPT", 'NO "Invalid script name"\r\n');
    const name = await set({ create: { c1: { name: "a/b", blobId: upload(FILTERS) } } });
    expect(name.notCreated?.c1).toMatchObject({ type: "invalidProperties", properties: ["name"] });

    fake.answers.set("PUTSCRIPT", 'NO "Error putting script"\r\n');
    const stored = await set({ create: { c1: { name: "a", blobId: upload(FILTERS) } } });
    expect(stored.notCreated?.c1).toMatchObject({ type: "serverFail", description: "Error putting script" });

    // A server without CHECKSCRIPT cannot be asked: its refusal is taken as the script's.
    fake.version = false;
    const unknown = await set({ create: { c1: { name: "a", blobId: upload(FILTERS) } } });
    expect(unknown.notCreated?.c1?.type).toBe("invalidSieve");
  });

  it("answers a rename the server refuses for its name, or for a script created since the listing", async () => {
    fake.scripts.set("a", "keep;");
    const id = await idOf("a");
    fake.answers.set("RENAMESCRIPT", "NO \"Invalid new Sieve script name 'a/b'.\"\r\n");
    expect((await set({ update: { [id]: { name: "a/b" } } })).notUpdated?.[id]).toMatchObject({
      type: "invalidProperties",
      properties: ["name"],
    });
    fake.answers.set("RENAMESCRIPT", 'NO (ALREADYEXISTS) "Script b already exists."\r\n');
    const taken = await set({ update: { [id]: { name: "b" } } });
    expect(taken.notUpdated?.[id]).toMatchObject({ type: "alreadyExists", existingId: expect.stringMatching(/^S/) });
    expect(taken.notUpdated?.[id]?.existingId).not.toBe(id);
  });

  it("answers a destroy the server refuses with its reason", async () => {
    fake.scripts.set("a", "keep;");
    const id = await idOf("a");
    fake.answers.set("DELETESCRIPT", 'NO (ACTIVE) "Active script cannot be deleted"\r\n');
    expect((await set({ destroy: [id] })).notDestroyed?.[id]?.type).toBe("sieveIsActive");
    fake.answers.set("DELETESCRIPT", 'NO (NONEXISTENT) "Script does not exist"\r\n');
    expect((await set({ destroy: [id] })).notDestroyed?.[id]?.type).toBe("notFound");
  });

  it("refuses a property SieveScript does not have and a server-set one given another value", async () => {
    fake.scripts.set("a", "keep;");
    const [s] = await scripts();
    const res = await set({
      create: { c1: { name: "b", blobId: upload(FILTERS), isActive: true } as never },
      update: { [s!.id]: { isActive: true, colour: "red" } as never },
    });
    expect(res.notCreated?.c1).toMatchObject({ type: "invalidProperties", properties: ["isActive"] });
    expect(res.notUpdated?.[s!.id]).toMatchObject({ type: "invalidProperties", properties: ["isActive", "colour"] });
    // A whole object passed back is no change.
    expect((await set({ update: { [s!.id]: { ...s } } })).updated).toHaveProperty(s!.id);
    expect([...fake.scripts]).toEqual([["a", "keep;"]]);
  });

  it("carries a quote and a backslash in a name to the server and back", async () => {
    fake.literalNames = true;
    const name = 'a "b" \\c';
    const res = await set({ create: { c1: { name, blobId: upload("keep;") } }, onSuccessActivateScript: "#c1" });
    expect(res.created?.c1).toMatchObject({ name, isActive: true });
    expect([...fake.scripts.keys()]).toEqual([name]);
    expect(fake.active).toBe(name);
    const [s] = await scripts();
    expect(s).toMatchObject({ name, isActive: true });
    expect(await fetchScriptBlob(ctx, s!.blobId)).toBe("keep;");
    const renamed = 'c\\ "d"';
    await set({ update: { [s!.id]: { name: renamed } } });
    expect([...fake.scripts.keys()]).toEqual([renamed]);
    expect(fake.active).toBe(renamed);
  });

  it("deactivates first when asked to deactivate and to activate, reporting both scripts", async () => {
    fake.scripts.set("a", "keep;");
    fake.scripts.set("b", "keep;");
    fake.active = "a";
    const a = await idOf("a");
    const b = await idOf("b");
    fake.commands = [];
    const res = await set({ onSuccessDeactivateScript: true, onSuccessActivateScript: b });
    expect(res.updated).toEqual({ [a]: { isActive: false }, [b]: { isActive: true } });
    expect(fake.commands.filter((v) => v === "SETACTIVE")).toHaveLength(2);
    expect(fake.active).toBe("b");
  });

  it("answers serverPartialFail, with the state moved, when the activation fails after a write", async () => {
    const { state } = await sieveScriptGet({ accountId, ids: null }, ctx);
    fake.answers.set("SETACTIVE", 'NO "Not now"\r\n');
    await expect(
      set({ create: { c1: { name: "filters", blobId: upload("keep;") } }, onSuccessActivateScript: "#c1" }),
    ).rejects.toMatchObject({ type: "serverPartialFail" });
    expect([...fake.scripts.keys()]).toEqual(["filters"]);
    expect((await sieveScriptGet({ accountId, ids: null }, ctx)).state).not.toBe(state);
  });

  it("answers the server's error, with the state where it was, when an activation alone fails", async () => {
    fake.scripts.set("a", "keep;");
    const id = await idOf("a");
    const { state } = await sieveScriptGet({ accountId, ids: null }, ctx);
    fake.answers.set("SETACTIVE", 'NO "Not now"\r\n');
    await expect(set({ onSuccessActivateScript: id })).rejects.toThrow(/Not now/);
    await expect(set({ onSuccessActivateScript: id })).rejects.not.toMatchObject({ type: "serverPartialFail" });
    expect((await sieveScriptGet({ accountId, ids: null }, ctx)).state).toBe(state);
  });

  it("keeps a script's id in a listing asked for while its rename is under way", async () => {
    fake.scripts.set("a", "keep;");
    const id = await idOf("a");
    // The listing is asked for once the server has renamed, before the call
    // that renamed has recorded it, and is given time to be answered.
    let listing: ReturnType<typeof scripts> | undefined;
    const rename = SieveClient.prototype.renameScript;
    vi.spyOn(SieveClient.prototype, "renameScript").mockImplementation(async function (this: SieveClient, from, to) {
      await rename.call(this, from, to);
      listing = scripts();
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    await set({ update: { [id]: { name: "b" } } });
    vi.restoreAllMocks();
    expect(await listing).toMatchObject([{ id, name: "b" }]);
    expect(await idOf("b")).toBe(id);
  });

  it("keeps the id with the new name when the store saw that name before the rename was recorded", async () => {
    const id = store.sieveScriptIds(ctx.account.id, ["a"]).get("a")!;
    // What a listing taken right after the server's RENAMESCRIPT records.
    expect(store.sieveScriptIds(ctx.account.id, ["b"]).get("b")).not.toBe(id);
    store.renameSieveScript(ctx.account.id, id, "b");
    expect(store.sieveScriptIds(ctx.account.id, ["b"]).get("b")).toBe(id);
    expect(store.sieveScriptName(ctx.account.id, id)).toBe("b");
  });

  it("ignores an id to activate that names no script", async () => {
    fake.scripts.set("filters", FILTERS);
    const res = await set({ onSuccessActivateScript: "Snothing" });
    expect(res.updated).toBeNull();
    expect(fake.active).toBeNull();
  });

  it.each([
    ["with RENAMESCRIPT", true],
    ["on a server without it", false],
  ])("renames an active script %s, keeping its id and its place", async (_label, version) => {
    fake.version = version;
    fake.scripts.set("filters", FILTERS);
    fake.active = "filters";
    const id = await idOf("filters");
    const res = await set({ update: { [id]: { name: "rules" } } });
    expect(res.updated).toEqual({ [id]: null });
    expect([...fake.scripts.keys()]).toEqual(["rules"]);
    expect(fake.active).toBe("rules");
    expect(await idOf("rules")).toBe(id);
    expect(fake.commands.includes("RENAMESCRIPT")).toBe(version);
  });
});

describe("SieveScript/query", () => {
  it("filters on name and isActive and sorts on both", async () => {
    for (const name of ["b-filters", "a-filters", "other"]) fake.scripts.set(name, FILTERS);
    fake.active = "other";
    const all = await scripts();
    const id = (name: string) => all.find((s) => s.name === name)!.id;
    const byName = await sieveScriptQuery({ accountId, filter: { name: "FILTERS" }, sort: [{ property: "name" }] }, ctx);
    expect(byName.ids).toEqual([id("a-filters"), id("b-filters")]);
    const active = await sieveScriptQuery({ accountId, filter: { isActive: true }, calculateTotal: true }, ctx);
    expect(active).toMatchObject({ ids: [id("other")], total: 1 });
    const page = await sieveScriptQuery({ accountId, sort: [{ property: "name", isAscending: false }], position: 1, limit: 1 }, ctx);
    expect(page).toMatchObject({ position: 1, ids: [id("b-filters")] });
    await expect(sieveScriptQuery({ accountId, sort: [{ property: "blobId" }] }, ctx)).rejects.toMatchObject({ type: "unsupportedSort" });
    await expect(sieveScriptQuery({ accountId, filter: { blobId: "x" } as never }, ctx)).rejects.toMatchObject({ type: "unsupportedFilter" });
  });

  it("starts at an anchor, and refuses one it does not find and a negative limit", async () => {
    for (const name of ["a", "b", "c"]) fake.scripts.set(name, FILTERS);
    const all = await scripts();
    const id = (name: string) => all.find((s) => s.name === name)!.id;
    const sort = [{ property: "name" }];
    const from = await sieveScriptQuery({ accountId, sort, anchor: id("b"), position: 5 }, ctx);
    expect(from).toMatchObject({ position: 1, ids: [id("b"), id("c")] });
    const before = await sieveScriptQuery({ accountId, sort, anchor: id("b"), anchorOffset: -1, limit: 1 }, ctx);
    expect(before).toMatchObject({ position: 0, ids: [id("a")] });
    await expect(sieveScriptQuery({ accountId, anchor: "Snope" }, ctx)).rejects.toMatchObject({ type: "anchorNotFound" });
    await expect(sieveScriptQuery({ accountId, limit: -1 }, ctx)).rejects.toMatchObject({ type: "invalidArguments" });
    expect((await sieveScriptQuery({ accountId, limit: 0 }, ctx)).ids).toEqual([]);
  });
});

describe("SieveScript/validate", () => {
  it.each([
    ["with CHECKSCRIPT", true],
    ["by storing and removing a scratch script without it", false],
  ])("validates %s", async (_label, version) => {
    fake.version = version;
    expect((await sieveScriptValidate({ accountId, blobId: upload(FILTERS) }, ctx)).error).toBeNull();
    const bad = await sieveScriptValidate({ accountId, blobId: upload("bogus;") }, ctx);
    expect(bad.error?.type).toBe("invalidSieve");
    expect(fake.scripts.size).toBe(0);
  });

  it("fails the call, without a verdict on the script, when the server answers with a response code", async () => {
    fake.answers.set("CHECKSCRIPT", 'NO (TRYLATER) "Busy"\r\n');
    await expect(sieveScriptValidate({ accountId, blobId: upload(FILTERS) }, ctx)).rejects.toThrow(/Busy/);
  });

  it("answers blobNotFound for a blob the account does not have", async () => {
    expect((await sieveScriptValidate({ accountId, blobId: "Unone" }, ctx)).error?.type).toBe("blobNotFound");
  });
});

describe("the responder's script", () => {
  const vacation = (singleton: Record<string, unknown>) =>
    vacationSet({ accountId, update: { singleton } }, ctx) as Promise<Record<string, unknown>>;
  /** What VacationResponse/get reads from the server, past its cache. */
  const stored = async () => {
    store.bumpState(ctx.account.id, "vacation");
    return (await vacationGet({ accountId }, ctx)).list[0]!;
  };
  const responder = (state: "enabled" | "disabled", text: string) =>
    `require ["vacation"];\n\n# bulwark-vacation: ${state}\n# bulwark.text=${Buffer.from(text).toString("base64")}\n` +
    (state === "enabled" ? `\nvacation :days 1 "${text}";\n` : "");
  const FOREIGN = 'require ["vacation"];\nvacation "mine";\n';

  it("is written as vacation, which the filters can include to keep both running", async () => {
    fake.scripts.set("filters", FILTERS);
    fake.active = "filters";
    await vacation({ isEnabled: true, textBody: "Away." });
    expect(fake.active).toBe("vacation");
    // What a client such as Bulwark does next on Stalwart: its filters,
    // including the responder, take the active slot back.
    const id = await idOf("filters");
    const withInclude = `require ["fileinto", "include"];\ninclude :personal :optional "vacation";\n${FILTERS}`;
    await set({ update: { [id]: { blobId: upload(withInclude) } }, onSuccessActivateScript: id });
    expect(fake.active).toBe("filters");
    expect(fake.scripts.get("filters")).toBe(withInclude);
    expect(fake.scripts.get("vacation")).toMatch(/vacation :days 1 "Away\."/);
    store.bumpState(ctx.account.id, "vacation");
    expect((await vacationGet({ accountId }, ctx)).list[0]).toMatchObject({ isEnabled: false, textBody: "Away." });
  });

  it("is listed as vacation under its old name, and moved to it, active, by the next write", async () => {
    const old = 'require ["vacation"];\n# bulwark-vacation: enabled\n# bulwark.text=' + Buffer.from("Hi").toString("base64") + '\nvacation :days 1 "Hi";\n';
    fake.scripts.set("bulwark-vacation", old);
    fake.active = "bulwark-vacation";
    const [listed] = await scripts();
    expect(listed).toMatchObject({ name: "vacation", isActive: true });
    expect(await fetchScriptBlob(ctx, listed!.blobId)).toBe(old);
    await set({ create: { c1: { name: "filters", blobId: upload(FILTERS) } } });
    expect([...fake.scripts.keys()].sort()).toEqual(["filters", "vacation"]);
    expect(fake.active).toBe("vacation");
    expect(await idOf("vacation")).toBe(listed!.id);
  });

  it("is moved from its old name on a server without RENAMESCRIPT by a copy, active, and the old one removed", async () => {
    fake.version = false;
    fake.scripts.set("bulwark-vacation", 'require ["vacation"];\n# bulwark-vacation: enabled\nvacation "Hi";\n');
    fake.active = "bulwark-vacation";
    await set({ create: { c1: { name: "filters", blobId: upload(FILTERS) } } });
    expect([...fake.scripts.keys()].sort()).toEqual(["filters", "vacation"]);
    expect(fake.active).toBe("vacation");
    expect(fake.commands).not.toContain("RENAMESCRIPT");
  });

  it("moves an old-name script on a VacationResponse/set too, leaving no copy behind", async () => {
    fake.scripts.set("bulwark-vacation", 'require ["vacation"];\n# bulwark-vacation: disabled\n');
    await vacation({ isEnabled: true, textBody: "Away." });
    expect([...fake.scripts.keys()]).toEqual(["vacation"]);
    expect(fake.active).toBe("vacation");
  });

  it("gives its place back to the script it took it from, renamed since", async () => {
    fake.scripts.set("filters", FILTERS);
    fake.active = "filters";
    await vacation({ isEnabled: true, textBody: "Away." });
    expect(fake.active).toBe("vacation");
    await set({ update: { [await idOf("filters")]: { name: "rules" } } });
    await vacation({ isEnabled: false });
    expect(fake.active).toBe("rules");
  });

  it("reads as off in the active slot without the action, and is switched on by its activation", async () => {
    fake.scripts.set("vacation", responder("disabled", "Away"));
    fake.active = "vacation";
    expect(await stored()).toMatchObject({ isEnabled: false, textBody: "Away" });
    await set({ onSuccessActivateScript: await idOf("vacation") });
    expect(fake.active).toBe("vacation");
    expect(fake.scripts.get("vacation")).toMatch(/^vacation :days 1 "Away"/m);
    expect(await stored()).toMatchObject({ isEnabled: true, textBody: "Away" });
  });

  it("is read under its old name without being moved", async () => {
    fake.scripts.set("bulwark-vacation", responder("enabled", "Hi"));
    fake.active = "bulwark-vacation";
    expect(await stored()).toMatchObject({ isEnabled: true, textBody: "Hi" });
    expect(fake.commands.filter((v) => v === "RENAMESCRIPT" || v === "PUTSCRIPT")).toEqual([]);
  });

  it("keeps its old name beside a vacation script another client wrote, which is left as it is", async () => {
    fake.scripts.set("vacation", FOREIGN);
    expect(await vacation({ isEnabled: true, textBody: "Away." })).toMatchObject({ updated: { singleton: null } });
    expect(fake.scripts.get("vacation")).toBe(FOREIGN);
    expect(fake.scripts.get("bulwark-vacation")).toMatch(/vacation :days 1 "Away\."/);
    expect(fake.active).toBe("bulwark-vacation");
    expect(await stored()).toMatchObject({ isEnabled: true, textBody: "Away." });

    const listed = await scripts();
    expect(listed.map((s) => [s.name, s.isActive])).toEqual([
      ["vacation", false],
      ["bulwark-vacation", true],
    ]);
    const [foreign, ours] = listed;
    const res = await set({
      update: { [ours!.id]: { blobId: upload(FILTERS) }, [foreign!.id]: { blobId: upload(FILTERS) } },
    });
    expect(res.notUpdated).toMatchObject({ [ours!.id]: { type: "forbidden" } });
    expect(res.updated).toHaveProperty(foreign!.id);
    expect((await set({ destroy: [ours!.id] })).notDestroyed).toMatchObject({ [ours!.id]: { type: "forbidden" } });
  });

  it("is still the one read and switched off when a vacation script another client wrote sits beside the old name", async () => {
    fake.scripts.set("vacation", FOREIGN);
    fake.scripts.set("bulwark-vacation", responder("enabled", "Away"));
    fake.active = "bulwark-vacation";
    expect(await stored()).toMatchObject({ isEnabled: true, textBody: "Away" });

    expect(await vacation({ isEnabled: false })).toMatchObject({ updated: { singleton: null } });
    expect(fake.active).toBeNull();
    expect([...fake.scripts.keys()]).toEqual(["vacation", "bulwark-vacation"]);
    expect(fake.scripts.get("vacation")).toBe(FOREIGN);
    expect(await stored()).toMatchObject({ isEnabled: false, textBody: "Away" });
  });

  it("takes the name vacation beside a script called Vacation, and is switched off there", async () => {
    fake.scripts.set("Vacation", FOREIGN);
    fake.scripts.set("bulwark-vacation", responder("enabled", "Away"));
    fake.active = "bulwark-vacation";
    const before = await scripts();
    expect(before.map((s) => s.name)).toEqual(["Vacation", "vacation"]);

    expect(await vacation({ isEnabled: false })).toMatchObject({ updated: { singleton: null } });
    expect(fake.active).toBeNull();
    expect([...fake.scripts.keys()]).toEqual(["Vacation", "vacation"]);
    expect(fake.scripts.get("Vacation")).toBe(FOREIGN);
    expect(await stored()).toMatchObject({ isEnabled: false, textBody: "Away" });
    expect((await scripts()).map((s) => s.id)).toEqual(before.map((s) => s.id));
  });

  it("does not take over a bulwark-vacation script it did not write", async () => {
    fake.scripts.set("bulwark-vacation", FOREIGN);
    expect((await scripts()).map((s) => s.name)).toEqual(["bulwark-vacation"]);
    await set({ create: { c1: { name: "filters", blobId: upload(FILTERS) } } });
    expect(fake.commands).not.toContain("RENAMESCRIPT");
    await vacation({ isEnabled: true, textBody: "Away." });
    expect(fake.scripts.get("bulwark-vacation")).toBe(FOREIGN);
    expect(fake.active).toBe("vacation");
  });

  it("refuses VacationResponse/set when scripts it did not write hold both names", async () => {
    fake.scripts.set("vacation", FOREIGN);
    fake.scripts.set("bulwark-vacation", FOREIGN);
    const res = await vacation({ isEnabled: true, textBody: "Away." });
    expect(res.notUpdated).toMatchObject({ singleton: { type: "forbidden" } });
    expect([...fake.scripts.values()]).toEqual([FOREIGN, FOREIGN]);
    expect(fake.active).toBeNull();
  });

  it("takes a script it cannot read as its own: blank when read, written over by a whole response", async () => {
    fake.scripts.set("vacation", FOREIGN);
    fake.active = "vacation";
    fake.answers.set("GETSCRIPT", 'NO "Cannot read the script"\r\n');
    expect(await stored()).toMatchObject({ isEnabled: true, textBody: null });
    await expect(vacation({ subject: "Back soon" })).rejects.toThrow(/Cannot read/);
    expect(fake.scripts.get("vacation")).toBe(FOREIGN);

    const whole = { isEnabled: true, fromDate: null, toDate: null, subject: null, textBody: "Away.", htmlBody: null };
    expect(await vacation(whole)).toMatchObject({ updated: { singleton: null } });
    expect(fake.scripts.get("vacation")).toMatch(/vacation :days 1 "Away\."/);
  });

  it("leaves one script, under the old name, when a move by copy cannot be activated", async () => {
    fake.version = false;
    fake.scripts.set("bulwark-vacation", responder("enabled", "Hi"));
    fake.active = "bulwark-vacation";
    fake.answers.set("SETACTIVE", 'NO "Not now"\r\n');
    const res = await set({ create: { c1: { name: "filters", blobId: upload(FILTERS) } } });
    expect(res.created?.c1).toMatchObject({ name: "filters" });
    expect([...fake.scripts.keys()]).toEqual(["bulwark-vacation", "filters"]);
    expect(fake.active).toBe("bulwark-vacation");
    expect(await stored()).toMatchObject({ isEnabled: true, textBody: "Hi" });
  });

  it("leaves the old name in place when the server refuses the move", async () => {
    fake.scripts.set("bulwark-vacation", responder("enabled", "Hi"));
    fake.active = "bulwark-vacation";
    fake.answers.set("RENAMESCRIPT", 'NO "Not now"\r\n');
    const before = await scripts();
    expect(await vacation({ isEnabled: false })).toMatchObject({ updated: { singleton: null } });
    expect([...fake.scripts.keys()]).toEqual(["bulwark-vacation"]);
    expect(fake.active).toBeNull();
    expect(await scripts()).toMatchObject([{ id: before[0]!.id, name: "vacation", isActive: false }]);
  });
});

describe("session", () => {
  const cfg = { publicUrl: "http://localhost", limits: {} } as unknown as AppConfig;
  const caps = { implementation: "FakeSieve 1.0", extensions: ["fileinto", "include"], notify: [], maxRedirects: 4 };

  it("offers vacation only on accounts with a capable or unprobed Sieve service", () => {
    const key = "urn:ietf:params:jmap:vacationresponse";
    const absent = buildSession(cfg, "id", ctx.account, { ...ctx.provider, sieve: null });
    const unknown = buildSession(cfg, "id", ctx.account, ctx.provider);
    const unsupported = buildSession(cfg, "id", ctx.account, ctx.provider, caps);
    const supported = buildSession(cfg, "id", ctx.account, ctx.provider, { ...caps, extensions: ["Vacation"] });
    for (const session of [absent, unsupported, unknown, supported]) {
      const expected = session === unknown || session === supported;
      expect(key in session.capabilities).toBe(expected);
      expect(key in session.accounts[accountId]!.accountCapabilities).toBe(expected);
      expect(key in session.primaryAccounts).toBe(expected);
    }
    expect(absent.state).not.toBe(unknown.state);
  });

  it("advertises RFC 9661 when the provider has ManageSieve, implementation at the session level only", () => {
    const session = buildSession(cfg, "id", ctx.account, ctx.provider, caps);
    expect(session.capabilities["urn:ietf:params:jmap:sieve"]).toEqual({ implementation: "FakeSieve 1.0" });
    expect(session.accounts[accountId]!.accountCapabilities["urn:ietf:params:jmap:sieve"]).toMatchObject({
      sieveExtensions: ["fileinto", "include"],
      maxNumberRedirects: 4,
      notificationMethods: null,
    });
    expect(session.primaryAccounts["urn:ietf:params:jmap:sieve"]).toBe(accountId);
    const without = buildSession(cfg, "id", ctx.account, { ...ctx.provider, sieve: null }, caps);
    expect(without.capabilities).not.toHaveProperty("urn:ietf:params:jmap:sieve");
  });

  it("leaves RFC 9661 out while the server's capabilities are not known, and changes its state with them", () => {
    const unknown = buildSession(cfg, "id", ctx.account, ctx.provider, null);
    expect(unknown.capabilities).not.toHaveProperty("urn:ietf:params:jmap:sieve");
    expect(unknown.accounts[accountId]!.accountCapabilities).not.toHaveProperty("urn:ietf:params:jmap:sieve");
    expect(unknown.primaryAccounts).not.toHaveProperty("urn:ietf:params:jmap:sieve");
    expect(unknown.state).toBe(`s${accountId}v-id`);

    const known = buildSession(cfg, "id", ctx.account, ctx.provider, caps);
    expect(known.state).not.toBe(unknown.state);
    expect(buildSession(cfg, "id", ctx.account, ctx.provider, { ...caps, extensions: ["fileinto"] }).state).not.toBe(known.state);
    expect(buildSession(cfg, "id", ctx.account, ctx.provider, { ...caps }).state).toBe(known.state);
  });
});
