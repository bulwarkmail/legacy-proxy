// The master script: SieveScript/* and the vacation responder against the
// in-memory ManageSieve server of fake-sieve.ts, which offers `include`
// here, so that the responder runs beside the active script.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeSieve } from "./fake-sieve.js";
import { SieveClient, SieveCommandError } from "../../src/sieve/client.js";
import { fetchScriptBlob, sieveScriptGet, sieveScriptQuery, sieveScriptSet, type SieveCtx } from "../../src/jmap/methods/sieve.js";
import { resetVacationCache, vacationGet, vacationSet } from "../../src/jmap/methods/vacation.js";
import {
  MASTER_NAME,
  activate,
  activeScript,
  build,
  excludeResponder,
  includeResponder,
  includes,
  isMaster,
  rename,
  scriptIncludes,
} from "../../src/sieve/master.js";
import { Store } from "../../src/state/store.js";
import type { ProviderConfig } from "../../src/util/config.js";

const FILTERS = 'require ["fileinto"]; if header :contains "subject" "invoice" { fileinto "Invoices"; }';
const HEADER =
  "# legacy-proxy master script: it holds no rule and includes the scripts that run (RFC 6609),\r\n" +
  "# the one chosen as active and, while it is on, the vacation responder's. Do not put rules here.\r\n";
/** A master as the proxy writes it. */
const master = (...lines: string[]) => `${HEADER}require ["include"];\r\n${lines.map((l) => `${l}\r\n`).join("")}`;
const RESPONDER_LINE = 'include :personal :optional "vacation";';
const responder = (state: "enabled" | "disabled", text: string, previous?: string) =>
  `require ["vacation"];\n\n# bulwark-vacation: ${state}\n# bulwark.text=${Buffer.from(text).toString("base64")}\n` +
  (previous ? `# bulwark.previous=${Buffer.from(previous).toString("base64")}\n` : "") +
  (state === "enabled" ? `\nvacation :days 1 "${text}";\n` : "");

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

async function listed(): Promise<[string, boolean][]> {
  return (await scripts()).map((s) => [s.name, s.isActive]);
}

async function idOf(name: string): Promise<string> {
  return (await scripts()).find((s) => s.name === name)!.id;
}

const set = (args: Omit<Parameters<typeof sieveScriptSet>[0], "accountId">) => sieveScriptSet({ accountId, ...args }, ctx);
const vacation = (singleton: Record<string, unknown>) =>
  vacationSet({ accountId, update: { singleton } }, ctx) as Promise<Record<string, unknown>>;
/** What VacationResponse/get reads from the server, past its cache. */
const away = async () => {
  store.bumpState(ctx.account.id, "vacation");
  return (await vacationGet({ accountId }, ctx)).list[0]!;
};
const writes = () => fake.commands.filter((v) => ["PUTSCRIPT", "SETACTIVE", "RENAMESCRIPT", "DELETESCRIPT"].includes(v));

/** The scripts a script includes, comments aside. */
const included = (body: string) =>
  [...body.replace(/\/\*[\s\S]*?\*\/|#.*/g, "").matchAll(/(?:^|[\s;{}])include\s[^";]*"([^"]*)"/gi)].map((m) => m[1]!);

/** The scripts a message goes through, from the active one down its includes, a script counted each time it runs. */
function running(name: string | null = fake.active): string[] {
  const body = name === null ? undefined : fake.scripts.get(name);
  if (name === null || body === undefined) return [];
  return [name, ...included(body).flatMap((n) => running(n))];
}

/** How many vacation actions a message meets; a server fails the script at the second. */
const replies = () => running().filter((name) => /^\s*vacation\s/m.test(fake.scripts.get(name)!)).length;

beforeAll(() => fake.listen());
afterAll(() => fake.close());
beforeEach(() => {
  fake.scripts.clear();
  fake.active = null;
  fake.extensions = "fileinto vacation include imap4flags";
  fake.version = true;
  fake.answers.clear();
  fake.commands = [];
  resetVacationCache();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "lproxy-sieve-master-"));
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

describe("the text of a master", () => {
  it("is recognised by its first line, not by what it includes", () => {
    expect(isMaster(build(null))).toBe(true);
    expect(build(null)).toBe(master());
    expect(build("filters")).toBe(master('include :personal "filters";'));
    expect(isMaster('require ["include"];\ninclude :personal "roundcube";\n')).toBe(false);
    expect(isMaster(FILTERS)).toBe(false);
  });

  it("runs one script as the active one, where the previous one stood", () => {
    const body = includeResponder(build("filters"), "vacation");
    expect(activeScript(body)).toBe("filters");
    expect(activate(body, "more")).toBe(master(RESPONDER_LINE, 'include :personal "more";'));
    expect(activate(body, null)).toBe(master(RESPONDER_LINE));
    expect(activeScript(activate(body, null))).toBeNull();
    expect(activate(activate(body, null), "filters")).toBe(body);
    expect(activate(body, "filters")).toBe(body);
  });

  it("adds and removes the responder's line and no other, the responder first", () => {
    const off = build("filters");
    const on = includeResponder(off, "vacation");
    expect(on).toBe(master(RESPONDER_LINE, 'include :personal "filters";'));
    expect(includeResponder(on, "vacation")).toBe(on);
    expect(includes(on, "vacation")).toBe(true);
    expect(excludeResponder(on, "vacation")).toBe(off);
    expect(excludeResponder(off, "vacation")).toBe(off);
    expect(excludeResponder(on, "filters")).toBe(on);
    expect(includeResponder(build(null), "bulwark-vacation")).toBe(master('include :personal :optional "bulwark-vacation";'));
  });

  it("follows a rename, and carries a quote and a backslash in a name", () => {
    const body = includeResponder(build('my"ru\\les'), "bulwark-vacation");
    expect(body).toContain('include :personal "my\\"ru\\\\les";');
    expect(activeScript(body)).toBe('my"ru\\les');
    expect(rename(body, 'my"ru\\les', "rules")).toBe(master('include :personal :optional "bulwark-vacation";', 'include :personal "rules";'));
    expect(rename(body, "bulwark-vacation", "vacation")).toContain(RESPONDER_LINE);
    expect(rename(body, "absent", "x")).toBe(body);
  });

  it("keeps a line it did not write, the line endings, and adds a require when there is none", () => {
    const hand = `${HEADER.replace(/\r\n/g, "\n")}# a note\ninclude :global "site";\ninclude :personal "filters";\n`;
    expect(includeResponder(hand, "vacation")).toBe(
      `require ["include"];\n${HEADER.replace(/\r\n/g, "\n")}# a note\ninclude :global "site";\n${RESPONDER_LINE}\ninclude :personal "filters";\n`,
    );
    expect(activeScript(hand)).toBe("filters");
    expect(includes(hand, "site")).toBe(false);
  });
});

describe("a script that includes another", () => {
  it("is told at the top level, under a test and without a location", () => {
    expect(scriptIncludes('require ["include"];\ninclude :personal :optional "vacation";\n', "vacation")).toBe(true);
    expect(scriptIncludes('require ["include"];\nINCLUDE "vacation";', "vacation")).toBe(true);
    expect(scriptIncludes('if envelope :domain :is "from" ["example.org"] {\n    include :personal :optional "vacation";\n}', "vacation")).toBe(true);
    expect(scriptIncludes('include :once :optional "va\\"cation";', 'va"cation')).toBe(true);
  });

  it("is not taken from a comment, a string, a global include or another name", () => {
    expect(scriptIncludes('# include :personal "vacation";\nkeep;', "vacation")).toBe(false);
    expect(scriptIncludes('/* {"includeVacation":true}\ninclude :personal "vacation"; */\nkeep;', "vacation")).toBe(false);
    expect(scriptIncludes('if header :contains "subject" "include \\"vacation\\";" { keep; }', "vacation")).toBe(false);
    expect(scriptIncludes('vacation text:\ninclude :personal "vacation";\n.\n;', "vacation")).toBe(false);
    expect(scriptIncludes('include :global "vacation";', "vacation")).toBe(false);
    expect(scriptIncludes('include :personal "vacation-2";', "vacation")).toBe(false);
    expect(scriptIncludes(FILTERS, "vacation")).toBe(false);
  });

  it("ends a multi-line string where the mail server does", () => {
    const line = 'include :personal "vacation";';
    expect(scriptIncludes(`vacation TEXT:\r\n${line}\r\n.\r\n;`, "vacation")).toBe(false);
    expect(scriptIncludes(`vacation text: # away\r\n\u2028.\u2028\r\n${line}\r\n.\r\n;`, "vacation")).toBe(false);
    expect(scriptIncludes(`vacation text:\r\n..\r\n.\r\n;\r\n${line}`, "vacation")).toBe(true);
  });

  it("reads a script of the largest size", () => {
    const size = 1024 * 1024;
    const started = Date.now();
    for (const body of [`vacation TEXT:\n${"/* ".repeat(size / 3)}`, "/* ".repeat(size / 3), `"${'\\"'.repeat(size / 2)}`]) {
      expect(scriptIncludes(body, "vacation")).toBe(false);
    }
    const spaced = `${build("filters")}${"\n".repeat(size / 8)}keep;\n`.replace('require ["include"];', "");
    expect(includeResponder(spaced, "vacation")).toContain(RESPONDER_LINE);
    expect(Date.now() - started).toBeLessThan(3000);
  });
});

describe("on a server with include", () => {
  it("switches the active script and the responder when both are asked for at once", async () => {
    await set({ create: { c1: { name: "filters", blobId: upload(FILTERS) } }, onSuccessActivateScript: "#c1" });
    await set({ create: { c1: { name: "more", blobId: upload(FILTERS) } } });
    await vacation({ isEnabled: true, textBody: "Away." });
    await Promise.all([set({ onSuccessActivateScript: await idOf("more") }), vacation({ isEnabled: false })]);
    expect(fake.scripts.get(MASTER_NAME)).toBe(master('include :personal "more";'));
  });

  it("writes no master before the responder is switched on: SETACTIVE moves the slot", async () => {
    const res = await set({ create: { c1: { name: "filters", blobId: upload(FILTERS) } }, onSuccessActivateScript: "#c1" });
    expect(res.created?.c1).toMatchObject({ name: "filters", isActive: true });
    expect(fake.active).toBe("filters");
    expect([...fake.scripts.keys()]).toEqual(["filters"]);
    await vacation({ isEnabled: false, textBody: "Away." });
    expect(fake.active).toBe("filters");
    expect([...fake.scripts.keys()]).toEqual(["filters", "vacation"]);
  });

  it("runs the responder beside the active script, which stays the active one, and hides the master", async () => {
    await set({ create: { c1: { name: "filters", blobId: upload(FILTERS) } }, onSuccessActivateScript: "#c1" });
    const before = await sieveScriptGet({ accountId, ids: null }, ctx);
    expect(await vacation({ isEnabled: true, subject: "Away", textBody: "Back soon" })).toMatchObject({ updated: { singleton: null } });
    expect(fake.active).toBe(MASTER_NAME);
    expect(fake.scripts.get(MASTER_NAME)).toBe(master(RESPONDER_LINE, 'include :personal "filters";'));
    expect(fake.scripts.get("filters")).toBe(FILTERS);
    expect(fake.scripts.get("vacation")).toContain('vacation :days 1 :subject "Away" "Back soon";');
    expect(fake.scripts.get("vacation")).not.toContain("bulwark.previous");
    expect(running()).toEqual([MASTER_NAME, "vacation", "filters"]);
    expect(await away()).toMatchObject({ isEnabled: true, subject: "Away" });
    expect(await listed()).toEqual([
      ["filters", true],
      ["vacation", false],
    ]);
    expect((await sieveScriptQuery({ accountId, filter: { isActive: true } }, ctx)).ids).toEqual([await idOf("filters")]);
    expect((await sieveScriptGet({ accountId, ids: null }, ctx)).state).not.toBe(before.state);

    fake.commands = [];
    await vacation({ isEnabled: false });
    expect(fake.active).toBe(MASTER_NAME);
    expect(fake.scripts.get(MASTER_NAME)).toBe(master('include :personal "filters";'));
    expect(fake.scripts.get("vacation")).not.toMatch(/^vacation /m);
    expect(writes()).toEqual(["PUTSCRIPT", "PUTSCRIPT"]);
    expect(await away()).toMatchObject({ isEnabled: false, subject: "Away" });
    expect(await listed()).toEqual([
      ["filters", true],
      ["vacation", false],
    ]);

    await vacation({ isEnabled: true });
    expect(fake.scripts.get(MASTER_NAME)).toBe(master(RESPONDER_LINE, 'include :personal "filters";'));
  });

  it("writes a master that carries just the responder when no script is active", async () => {
    fake.scripts.set("spare", "keep;");
    await vacation({ isEnabled: true, textBody: "Away." });
    expect(fake.active).toBe(MASTER_NAME);
    expect(fake.scripts.get(MASTER_NAME)).toBe(master(RESPONDER_LINE));
    expect(await listed()).toEqual([
      ["spare", false],
      ["vacation", false],
    ]);
    expect(await away()).toMatchObject({ isEnabled: true });
    await vacation({ isEnabled: false });
    expect(fake.scripts.get(MASTER_NAME)).toBe(master());
    expect(fake.active).toBe(MASTER_NAME);
  });

  it("carries an include-only script it did not write like any other script", async () => {
    const wrapper = 'require ["include"];\r\ninclude :personal "roundcube";\r\n';
    fake.scripts.set("default", wrapper);
    fake.scripts.set("roundcube", FILTERS);
    fake.active = "default";
    expect(await listed()).toEqual([
      ["default", true],
      ["roundcube", false],
    ]);
    await vacation({ isEnabled: true, textBody: "Away." });
    expect(fake.scripts.get("default")).toBe(wrapper);
    expect(fake.scripts.get(MASTER_NAME)).toBe(master(RESPONDER_LINE, 'include :personal "default";'));
    expect(running()).toEqual([MASTER_NAME, "vacation", "default", "roundcube"]);
    expect(await listed()).toEqual([
      ["default", true],
      ["roundcube", false],
      ["vacation", false],
    ]);
  });

  it("leaves a script called main that is not a master where it is, and takes the next free name", async () => {
    fake.scripts.set(MASTER_NAME, 'require ["fileinto"];\nfileinto "Old";');
    fake.scripts.set("main-1", "keep;");
    fake.active = MASTER_NAME;
    await vacation({ isEnabled: true, textBody: "Away." });
    expect(fake.scripts.get(MASTER_NAME)).toContain('fileinto "Old"');
    expect(fake.scripts.get("main-1")).toBe("keep;");
    expect(fake.active).toBe("main-2");
    expect(fake.scripts.get("main-2")).toBe(master(RESPONDER_LINE, 'include :personal "main";'));
    expect(fake.commands).not.toContain("RENAMESCRIPT");
    expect(await listed()).toEqual([
      [MASTER_NAME, true],
      ["main-1", false],
      ["vacation", false],
    ]);
  });

  it("switches the active script in the master and leaves the responder's line", async () => {
    await set({ create: { a: { name: "filters", blobId: upload(FILTERS) } }, onSuccessActivateScript: "#a" });
    await vacation({ isEnabled: true, textBody: "Away." });
    const filters = await idOf("filters");
    const res = await set({ create: { b: { name: "more", blobId: upload("keep;") } }, onSuccessActivateScript: "#b" });
    expect(res.created?.b).toMatchObject({ isActive: true });
    expect(res.updated).toEqual({ [filters]: { isActive: false } });
    expect(fake.scripts.get(MASTER_NAME)).toBe(master(RESPONDER_LINE, 'include :personal "more";'));
    expect(fake.active).toBe(MASTER_NAME);
    expect(await listed()).toEqual([
      ["filters", false],
      ["vacation", false],
      ["more", true],
    ]);
    expect(await away()).toMatchObject({ isEnabled: true });
  });

  it("refuses to destroy the active script, deactivates it in the master, then destroys it", async () => {
    await set({ create: { c1: { name: "filters", blobId: upload(FILTERS) } }, onSuccessActivateScript: "#c1" });
    await vacation({ isEnabled: true, textBody: "Away." });
    const id = await idOf("filters");
    expect((await set({ destroy: [id] })).notDestroyed?.[id]?.type).toBe("sieveIsActive");
    const off = await set({ onSuccessDeactivateScript: true });
    expect(off.updated).toEqual({ [id]: { isActive: false } });
    expect(fake.active).toBe(MASTER_NAME);
    expect(fake.scripts.get(MASTER_NAME)).toBe(master(RESPONDER_LINE));
    expect(await away()).toMatchObject({ isEnabled: true });
    expect((await set({ destroy: [id] })).destroyed).toEqual([id]);
    expect(fake.scripts.has("filters")).toBe(false);
    expect(replies()).toBe(1);
  });

  it("keeps the active name, id and serverFail error when the master refuses a rename", async () => {
    await set({ create: { c1: { name: "filters", blobId: upload(FILTERS) } }, onSuccessActivateScript: "#c1" });
    await vacation({ isEnabled: true, textBody: "Away." });
    const id = await idOf("filters");
    fake.answers.set("PUTSCRIPT", 'NO "busy"\r\n');
    const res = await set({ update: { [id]: { name: "work" } } });
    expect(res.notUpdated?.[id]?.type).toBe("serverFail");
    expect(running()).toContain("filters");
    expect(fake.scripts.has("work")).toBe(false);
    expect(await idOf("filters")).toBe(id);
  });

  it("keeps the original name and reports serverPartialFail if restoring the body fails after a master failure", async () => {
    await set({ create: { c1: { name: "filters", blobId: upload(FILTERS) } }, onSuccessActivateScript: "#c1" });
    await vacation({ isEnabled: true, textBody: "Away." });
    const id = await idOf("filters");
    const updated = 'require ["fileinto"]; fileinto "Work";';
    let puts = 0;
    const origPut = SieveClient.prototype.putScript;
    vi.spyOn(SieveClient.prototype, "putScript").mockImplementation(async function (this: SieveClient, name, body) {
      if (++puts >= 2) throw new SieveCommandError("PUTSCRIPT", 'NO (QUOTA/MAXSIZE) "Full"', "QUOTA/MAXSIZE");
      return origPut.call(this, name, body);
    });
    try {
      await expect(set({ update: { [id]: { name: "work", blobId: upload(updated) } } })).rejects.toMatchObject({ type: "serverPartialFail" });
    } finally {
      vi.restoreAllMocks();
    }
    expect(fake.scripts.has("filters")).toBe(true);
    expect(fake.scripts.has("work")).toBe(false);
    expect(running()).toContain("filters");
  });

  it("renames the active script and follows it in the master, with the id it had", async () => {
    await set({ create: { c1: { name: "filters", blobId: upload(FILTERS) } }, onSuccessActivateScript: "#c1" });
    await vacation({ isEnabled: true, textBody: "Away." });
    const id = await idOf("filters");
    const res = await set({ update: { [id]: { name: "rules" } } });
    expect(res.notUpdated).toBeNull();
    expect(fake.scripts.get(MASTER_NAME)).toBe(master(RESPONDER_LINE, 'include :personal "rules";'));
    expect((await scripts()).find((s) => s.id === id)).toMatchObject({ name: "rules", isActive: true });
  });

  it("renames by copy on a server without RENAMESCRIPT, active or not, leaving one line", async () => {
    fake.version = false;
    await set({ create: { a: { name: "filters", blobId: upload(FILTERS) }, b: { name: "spare", blobId: upload("keep;") } }, onSuccessActivateScript: "#a" });
    await vacation({ isEnabled: true, textBody: "Away." });
    const [filters, spare] = await scripts();
    const res = await set({ update: { [filters!.id]: { name: "rules" }, [spare!.id]: { name: "extra" } } });
    expect(res.notUpdated).toBeNull();
    expect([...fake.scripts.keys()].sort()).toEqual(["extra", "main", "rules", "vacation"]);
    expect(fake.scripts.get(MASTER_NAME)).toBe(master(RESPONDER_LINE, 'include :personal "rules";'));
    expect((await scripts()).filter((s) => s.name !== "vacation")).toMatchObject([
      { id: filters!.id, name: "rules", isActive: true },
      { id: spare!.id, name: "extra", isActive: false },
    ]);
  });

  it("gives no script the master's name, and serves no blob for it", async () => {
    await vacation({ isEnabled: true, textBody: "Away." });
    fake.commands = [];
    const res = await set({ create: { a: { name: MASTER_NAME, blobId: upload("keep;") } } });
    expect(res.notCreated?.a).toMatchObject({ type: "alreadyExists" });
    expect(res.notCreated?.a).not.toHaveProperty("existingId");
    expect(writes()).toEqual([]);
    fake.scripts.set("script-1", "keep;");
    const unnamed = await set({ create: { d: { name: null, blobId: upload("keep;") } } });
    expect(unnamed.created?.d?.name).toBe("script-2");
    const id = unnamed.created!.d!.id!;
    expect((await set({ update: { [id]: { name: MASTER_NAME } } })).notUpdated?.[id]).toMatchObject({ type: "alreadyExists" });
    expect(await fetchScriptBlob(ctx, unnamed.created!.d!.blobId!)).toBe("keep;");
    expect((await scripts()).map((s) => s.name)).not.toContain(MASTER_NAME);
  });

  it("switches the responder on when its script is activated, and deactivates nothing", async () => {
    await set({ create: { c1: { name: "filters", blobId: upload(FILTERS) } }, onSuccessActivateScript: "#c1" });
    await vacation({ isEnabled: false, textBody: "Away." });
    const [filters, script] = await scripts();
    const sieve = (await sieveScriptGet({ accountId, ids: null }, ctx)).state;
    const state = (await vacationGet({ accountId }, ctx)).state;

    const res = await set({ onSuccessActivateScript: script!.id });
    const after = (await scripts()).find((s) => s.id === script!.id)!;
    expect(after.blobId).not.toBe(script!.blobId);
    expect(res.updated).toEqual({ [script!.id]: { blobId: after.blobId } });
    expect(res.newState).not.toBe(sieve);
    expect((await vacationGet({ accountId }, ctx)).state).not.toBe(state);
    expect((await vacationGet({ accountId }, ctx)).list[0]).toMatchObject({ isEnabled: true, textBody: "Away." });
    expect(fake.scripts.get(MASTER_NAME)).toBe(master(RESPONDER_LINE, 'include :personal "filters";'));
    expect(await listed()).toEqual([
      ["filters", true],
      ["vacation", false],
    ]);

    fake.commands = [];
    const again = await set({ onSuccessActivateScript: script!.id });
    expect(again.updated).toBeNull();
    expect(again.newState).toBe(again.oldState);
    expect(writes()).toEqual([]);

    expect((await set({ update: { [script!.id]: { blobId: upload(FILTERS) } } })).notUpdated?.[script!.id]?.type).toBe("forbidden");
    expect((await set({ destroy: [script!.id] })).notDestroyed?.[script!.id]?.type).toBe("forbidden");
    const off = await set({ onSuccessDeactivateScript: true });
    expect(off.updated).toEqual({ [filters!.id]: { isActive: false } });
    expect(await away()).toMatchObject({ isEnabled: true });
    expect(running()).toEqual([MASTER_NAME, "vacation"]);
  });

  it("moves both states with a VacationResponse/set, and neither with a refused one", async () => {
    const sieve = (await sieveScriptGet({ accountId, ids: null }, ctx)).state;
    const before = (await vacationGet({ accountId }, ctx)).state;
    await vacation({ isEnabled: true, fromDate: "2027-02-01T00:00:00Z", toDate: "2027-01-01T00:00:00Z" });
    expect((await vacationGet({ accountId }, ctx)).state).toBe(before);
    expect(fake.scripts.size).toBe(0);
    await vacation({ isEnabled: true, textBody: "Away." });
    expect((await vacationGet({ accountId }, ctx)).state).not.toBe(before);
    expect((await sieveScriptGet({ accountId, ids: null }, ctx)).state).not.toBe(sieve);
  });
});

describe("switching the responder on and off", () => {
  const FOREIGN = 'require ["vacation"];\nvacation "mine";\n';
  const accounts: Record<string, () => void> = {
    "a master running filters": () => {
      fake.scripts.set("filters", FILTERS);
      fake.scripts.set("old", "keep;");
      fake.scripts.set(MASTER_NAME, master('include :personal "filters";'));
      fake.active = MASTER_NAME;
    },
    "a plain active script and no master": () => {
      fake.scripts.set("roundcube", FILTERS);
      fake.scripts.set("spare", "keep;");
      fake.active = "roundcube";
    },
    "no script at all": () => {},
  };

  for (const [account, prepare] of Object.entries(accounts)) {
    for (const name of ["vacation", "bulwark-vacation"]) {
      it(`stops no other script: ${account}, the responder's script called ${name}`, async () => {
        prepare();
        if (name !== "vacation") fake.scripts.set("vacation", FOREIGN);
        const hadMaster = fake.active === MASTER_NAME;
        const before = running().filter((n) => n !== MASTER_NAME);
        const bodies = () => [...fake.scripts].filter(([n]) => n !== MASTER_NAME && n !== name);
        const scriptsBefore = bodies();
        const shown = await listed();

        await vacation({ isEnabled: true, textBody: "Away." });
        expect(fake.active).toBe(MASTER_NAME);
        expect(running()).toEqual([MASTER_NAME, name, ...before]);
        expect(bodies()).toEqual(scriptsBefore);
        expect((await listed()).filter(([n]) => n !== name)).toEqual(shown);
        expect(await away()).toMatchObject({ isEnabled: true, textBody: "Away." });
        const on = fake.scripts.get(MASTER_NAME)!;

        await vacation({ isEnabled: false });
        expect(fake.active).toBe(MASTER_NAME);
        expect(running()).toEqual([MASTER_NAME, ...before]);
        expect(fake.scripts.get(MASTER_NAME)).toBe(on.replace(`include :personal :optional "${name}";\r\n`, ""));
        expect(bodies()).toEqual(scriptsBefore);
        expect(await away()).toMatchObject({ isEnabled: false, textBody: "Away." });

        await vacation({ isEnabled: true });
        expect(fake.scripts.get(MASTER_NAME)).toBe(on);
        expect(await away()).toMatchObject({ isEnabled: true, textBody: "Away." });

        expect(fake.commands.filter((v) => v === "RENAMESCRIPT" || v === "DELETESCRIPT")).toEqual([]);
        expect(fake.commands.filter((v) => v === "SETACTIVE")).toHaveLength(hadMaster ? 0 : 1);
      });
    }
  }
});

describe("the responder's script under a master", () => {
  it("is moved from its old name by the next write, and its line with it", async () => {
    fake.scripts.set("bulwark-vacation", responder("enabled", "Hi"));
    fake.scripts.set("filters", FILTERS);
    fake.scripts.set(MASTER_NAME, master('include :personal :optional "bulwark-vacation";', 'include :personal "filters";'));
    fake.active = MASTER_NAME;
    const first = (await scripts()).find((s) => s.name === "vacation")!;
    expect(first.isActive).toBe(false);
    expect(await away()).toMatchObject({ isEnabled: true, textBody: "Hi" });

    await set({ create: { c1: { name: "more", blobId: upload("keep;") } } });
    expect(fake.scripts.has("bulwark-vacation")).toBe(false);
    expect(fake.scripts.get(MASTER_NAME)).toBe(master(RESPONDER_LINE, 'include :personal "filters";'));
    expect(await idOf("vacation")).toBe(first.id);
    expect(await away()).toMatchObject({ isEnabled: true, textBody: "Hi" });
  });

  it("is moved by copy on a server without RENAMESCRIPT, and still runs once", async () => {
    fake.version = false;
    fake.scripts.set("bulwark-vacation", responder("enabled", "Hi"));
    fake.scripts.set(MASTER_NAME, master('include :personal :optional "bulwark-vacation";'));
    fake.active = MASTER_NAME;
    await vacation({ subject: "Away" });
    expect([...fake.scripts.keys()].sort()).toEqual([MASTER_NAME, "vacation"]);
    expect(fake.scripts.get(MASTER_NAME)).toBe(master(RESPONDER_LINE));
    expect(replies()).toBe(1);
  });

  it("reads as off when nothing that runs includes it, though it carries the action", async () => {
    fake.scripts.set("vacation", responder("enabled", "Away"));
    fake.scripts.set("filters", FILTERS);
    fake.scripts.set(MASTER_NAME, master('include :personal "filters";'));
    fake.active = "filters";
    expect(await away()).toMatchObject({ isEnabled: false, textBody: "Away" });
    expect(writes()).toEqual([]);
  });

  it("is read as on, and switched off, when the script in the slot includes it and there is no master", async () => {
    fake.scripts.set("vacation", responder("enabled", "Away"));
    fake.scripts.set("filters", 'require ["include"];\ninclude :personal :optional "vacation";\nkeep;\n');
    fake.active = "filters";
    expect(await away()).toMatchObject({ isEnabled: true, textBody: "Away" });
    await vacation({ isEnabled: false });
    expect(fake.active).toBe("filters");
    expect(fake.scripts.has(MASTER_NAME)).toBe(false);
    expect(replies()).toBe(0);
    expect(await away()).toMatchObject({ isEnabled: false, textBody: "Away" });
  });

  it("reads as off under a line of the master when it does not carry the action", async () => {
    fake.scripts.set("vacation", responder("disabled", "Away"));
    fake.scripts.set(MASTER_NAME, master(RESPONDER_LINE));
    fake.active = MASTER_NAME;
    expect(await away()).toMatchObject({ isEnabled: false, textBody: "Away" });
  });
});

describe("an account whose responder's script holds the active slot", () => {
  beforeEach(() => {
    fake.scripts.set("filters", FILTERS);
    fake.scripts.set("vacation", responder("enabled", "Hi", "filters"));
    fake.active = "vacation";
  });

  it("is read as it stands, without a write", async () => {
    expect(await listed()).toEqual([
      ["filters", false],
      ["vacation", true],
    ]);
    expect(await away()).toMatchObject({ isEnabled: true, textBody: "Hi" });
    expect(writes()).toEqual([]);
  });

  it("gets a master running the filters again and the responder, on the next VacationResponse/set", async () => {
    await vacation({ subject: "Away" });
    expect(fake.active).toBe(MASTER_NAME);
    expect(fake.scripts.get(MASTER_NAME)).toBe(master(RESPONDER_LINE, 'include :personal "filters";'));
    expect(fake.scripts.get("filters")).toBe(FILTERS);
    expect(fake.scripts.get("vacation")).toContain('vacation :days 1 :subject "Away" "Hi";');
    expect(fake.scripts.get("vacation")).not.toContain("bulwark.previous");
    expect(running()).toEqual([MASTER_NAME, "vacation", "filters"]);
    expect(await away()).toMatchObject({ isEnabled: true, subject: "Away", textBody: "Hi" });
    expect(await listed()).toEqual([
      ["filters", true],
      ["vacation", false],
    ]);
  });

  it("keeps the filters running when that write switches the responder off", async () => {
    await vacation({ isEnabled: false });
    expect(fake.active).toBe(MASTER_NAME);
    expect(fake.scripts.get(MASTER_NAME)).toBe(master('include :personal "filters";'));
    expect(await away()).toMatchObject({ isEnabled: false, textBody: "Hi" });
    expect(replies()).toBe(0);
  });

  it("gets the master on the next SieveScript/set too, which reports the states moved", async () => {
    const state = (await vacationGet({ accountId }, ctx)).state;
    const res = await set({ create: { c1: { name: "more", blobId: upload("keep;") } } });
    expect(res.newState).not.toBe(res.oldState);
    expect((await vacationGet({ accountId }, ctx)).state).not.toBe(state);
    expect(fake.scripts.get(MASTER_NAME)).toBe(master(RESPONDER_LINE, 'include :personal "filters";'));
    expect(await away()).toMatchObject({ isEnabled: true, textBody: "Hi" });
    expect(await listed()).toEqual([
      ["filters", true],
      ["vacation", false],
      ["more", false],
    ]);
  });

  it("runs the responder once when the write that finds it there has the filters include it", async () => {
    const id = await idOf("filters");
    const including = `require ["include", "fileinto"];\ninclude :personal :optional "vacation";\nfileinto "Invoices";\n`;
    const res = await set({ update: { [id]: { blobId: upload(including) } }, onSuccessActivateScript: id });
    expect(res.notUpdated).toBeNull();
    expect(fake.scripts.get(MASTER_NAME)).toBe(master('include :personal "filters";'));
    expect(running()).toEqual([MASTER_NAME, "filters", "vacation"]);
    expect(replies()).toBe(1);
    expect(await away()).toMatchObject({ isEnabled: true, textBody: "Hi" });
  });

  it("carries nothing when the script it took the slot from is gone, or when it recorded none", async () => {
    fake.scripts.delete("filters");
    await vacation({ subject: "Away" });
    expect(fake.scripts.get(MASTER_NAME)).toBe(master(RESPONDER_LINE));

    fake.scripts.clear();
    fake.scripts.set("spare", "keep;");
    fake.scripts.set("bulwark-vacation", responder("enabled", "Hi"));
    fake.active = "bulwark-vacation";
    await vacation({ subject: "Away" });
    expect([...fake.scripts.keys()].sort()).toEqual([MASTER_NAME, "spare", "vacation"]);
    expect(fake.scripts.get(MASTER_NAME)).toBe(master(RESPONDER_LINE));
    expect(await away()).toMatchObject({ isEnabled: true, textBody: "Hi" });
  });
});

describe("on a server without include", () => {
  beforeEach(() => {
    fake.extensions = "fileinto vacation";
  });

  it("writes no master: SETACTIVE moves the one slot, and the responder takes it", async () => {
    await set({ create: { c1: { name: "filters", blobId: upload(FILTERS) }, c2: { name: MASTER_NAME, blobId: upload("keep;") } }, onSuccessActivateScript: "#c1" });
    expect(fake.active).toBe("filters");
    await vacation({ isEnabled: true, textBody: "Away." });
    expect(fake.active).toBe("vacation");
    expect(fake.scripts.get(MASTER_NAME)).toBe("keep;");
    expect(await listed()).toEqual([
      ["filters", false],
      [MASTER_NAME, false],
      ["vacation", true],
    ]);
    expect(await away()).toMatchObject({ isEnabled: true });
    await vacation({ isEnabled: false });
    expect(fake.active).toBe("filters");

    const res = await set({ onSuccessActivateScript: await idOf("vacation") });
    const { id, blobId } = (await scripts()).find((s) => s.name === "vacation")!;
    expect(res.updated).toEqual({ [await idOf("filters")]: { isActive: false }, [id]: { blobId, isActive: true } });
    expect(fake.active).toBe("vacation");
    expect(fake.scripts.get("vacation")).toMatch(/^vacation :days 1 "Away\."/m);
    // The filters get their place back.
    await vacation({ isEnabled: false });
    expect(fake.active).toBe("filters");
  });
});
