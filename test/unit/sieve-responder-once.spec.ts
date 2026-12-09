// The responder next to a client that includes the responder's script from
// its own filters script, as Bulwark does to narrow who is answered or when
// it finds the responder's script active in place of the filters. Each case
// is a sequence of the JMAP calls that client makes, against the in-memory
// ManageSieve server of fake-sieve.ts offering `include`, and ends with what
// a message would run through: the responder once while it is on (two
// vacation actions fail the script, RFC 5230 §4.7), and the filters always.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FakeSieve } from "./fake-sieve.js";
import { sieveScriptGet, sieveScriptSet, type SieveCtx } from "../../src/jmap/methods/sieve.js";
import { resetVacationCache, vacationGet, vacationSet } from "../../src/jmap/methods/vacation.js";
import { Store } from "../../src/state/store.js";
import type { ProviderConfig } from "../../src/util/config.js";

const RULE = 'if header :contains "subject" "invoice" {\n    fileinto "Invoices";\n}\n';
/** A filters script as Bulwark writes it: its metadata in a comment, then an include of the responder's script or none. */
function filters(include: "none" | "everyone" | "audience"): string {
  const metadata = { version: include === "audience" ? 2 : 1, rules: [], ...(include === "none" ? {} : { includeVacation: true }) };
  const requires = ["fileinto", ...(include === "none" ? [] : ["include"]), ...(include === "audience" ? ["envelope"] : [])].sort();
  const line = 'include :personal :optional "vacation";';
  const block =
    include === "none"
      ? ""
      : `\n# Vacation auto-reply\n${include === "audience" ? `if envelope :domain :is "from" ["example.org"] {\n    ${line}\n}` : line}\n`;
  return `/* @metadata:begin\n${JSON.stringify(metadata)}\n@metadata:end */\n\nrequire [${requires.map((r) => `"${r}"`).join(", ")}];\n${block}\n${RULE}`;
}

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

const set = (args: Omit<Parameters<typeof sieveScriptSet>[0], "accountId">) => sieveScriptSet({ accountId, ...args }, ctx);
const vacation = (singleton: Record<string, unknown>) =>
  vacationSet({ accountId, update: { singleton } }, ctx) as Promise<Record<string, unknown>>;
const enabled = async () => {
  store.bumpState(ctx.account.id, "vacation");
  return (await vacationGet({ accountId }, ctx)).list[0]!.isEnabled;
};

/** The client's createSieveScript: stored and activated in one call. */
async function createFilters(body: string): Promise<string> {
  const res = await set({ create: { "new-script": { name: "filters", blobId: upload(body) } }, onSuccessActivateScript: "#new-script" });
  expect(res.notCreated).toBeNull();
  return res.created!["new-script"]!.id!;
}

/** The client's updateSieveScript: new content, activated in the same call. */
async function writeFilters(id: string, body: string): Promise<void> {
  const res = await set({ update: { [id]: { blobId: upload(body) } }, onSuccessActivateScript: id });
  expect(res.notUpdated).toBeNull();
}

/** The scripts a script includes, comments aside. */
const included = (body: string) =>
  [...body.replace(/\/\*[\s\S]*?\*\/|#.*/g, "").matchAll(/(?:^|[\s;{}])include\s[^";]*"([^"]*)"/gi)].map((m) => m[1]!);

/** The scripts a message goes through, from the active one down its includes, a script counted each time it runs. */
function running(name: string | null = fake.active): string[] {
  const body = name === null ? undefined : fake.scripts.get(name);
  if (name === null || body === undefined) return [];
  return [name, ...included(body).flatMap((n) => running(n))];
}

const count = (name: string) => running().filter((n) => n === name).length;
/** How many vacation actions a message meets. */
const replies = () => running().filter((name) => /^\s*vacation\s/m.test(fake.scripts.get(name)!)).length;
/** Whether the responder's script is reached only under the client's test on the sender. */
const narrowed = () => fake.scripts.get("filters")!.includes("if envelope") && included(fake.scripts.get(fake.active!)!).includes("vacation") === false;

beforeAll(() => fake.listen());
afterAll(() => fake.close());
beforeEach(() => {
  fake.scripts.clear();
  fake.active = null;
  fake.extensions = "fileinto vacation include envelope imap4flags";
  fake.version = true;
  fake.answers.clear();
  fake.commands = [];
  resetVacationCache();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "lproxy-sieve-once-"));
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

describe("the responder beside filters a client writes", () => {
  it("runs once beside plain filters, which no call of the client has to rewrite", async () => {
    await createFilters(filters("none"));
    await vacation({ isEnabled: true, textBody: "Away." });
    expect(replies()).toBe(1);
    expect(count("filters")).toBe(1);
    expect(await enabled()).toBe(true);
    expect(await scripts()).toMatchObject([
      { name: "filters", isActive: true },
      { name: "vacation", isActive: false },
    ]);
  });

  it("runs once, under the client's test, when the filters include it for some senders", async () => {
    const id = await createFilters(filters("none"));
    await vacation({ isEnabled: true, textBody: "Away." });
    await writeFilters(id, filters("audience"));
    expect(replies()).toBe(1);
    expect(narrowed()).toBe(true);
    expect(count("filters")).toBe(1);
    expect(await enabled()).toBe(true);
  });

  it("stays under the client's test when the filters included it before the responder was switched on", async () => {
    const id = await createFilters(filters("none"));
    await vacation({ isEnabled: false, textBody: "Away." });
    await writeFilters(id, filters("audience"));
    expect(replies()).toBe(0);
    expect(await enabled()).toBe(false);
    await vacation({ isEnabled: true });
    expect(replies()).toBe(1);
    expect(narrowed()).toBe(true);
    expect(await enabled()).toBe(true);
  });

  it("creates the filters with the test already in them, the responder on and no script before", async () => {
    await vacation({ isEnabled: true, textBody: "Away." });
    expect(running()).toEqual([fake.active, "vacation"]);
    await createFilters(filters("audience"));
    expect(replies()).toBe(1);
    expect(narrowed()).toBe(true);
    expect(count("filters")).toBe(1);
  });

  it("runs once for every sender again when the audience is removed, whichever way the client writes it", async () => {
    const id = await createFilters(filters("none"));
    await vacation({ isEnabled: true, textBody: "Away." });
    await writeFilters(id, filters("audience"));
    await vacation({ subject: "Away" });
    await writeFilters(id, filters("everyone"));
    expect(replies()).toBe(1);
    expect(narrowed()).toBe(false);
    expect(await enabled()).toBe(true);
    await writeFilters(id, filters("none"));
    expect(replies()).toBe(1);
    expect(count("filters")).toBe(1);
    expect(await enabled()).toBe(true);
  });

  it("answers nobody once switched off, with the client's include still there or dropped after it", async () => {
    const id = await createFilters(filters("none"));
    await vacation({ isEnabled: true, textBody: "Away." });
    await writeFilters(id, filters("audience"));
    await vacation({ isEnabled: false });
    expect(replies()).toBe(0);
    expect(count("filters")).toBe(1);
    expect(await enabled()).toBe(false);
    await writeFilters(id, filters("none"));
    expect(replies()).toBe(0);
    expect(running()).not.toContain("vacation");
    expect(count("filters")).toBe(1);
    expect(await enabled()).toBe(false);
  });

  it("keeps running once when the filters script is replaced while it is on", async () => {
    const id = await createFilters(filters("none"));
    await vacation({ isEnabled: true, textBody: "Away." });
    await writeFilters(id, filters("none").replace("Invoices", "Bills"));
    expect(replies()).toBe(1);
    await writeFilters(id, filters("everyone"));
    expect(replies()).toBe(1);
    await writeFilters(id, 'require ["fileinto"];\nfileinto "Hand";\n');
    expect(replies()).toBe(1);
    expect(count("filters")).toBe(1);
    expect(await enabled()).toBe(true);
  });

  it("keeps running once when another script, with or without the include, becomes the active one", async () => {
    const id = await createFilters(filters("everyone"));
    await vacation({ isEnabled: true, textBody: "Away." });
    expect(replies()).toBe(1);
    const res = await set({ create: { b: { name: "other", blobId: upload("keep;") } }, onSuccessActivateScript: "#b" });
    expect(replies()).toBe(1);
    expect(count("other")).toBe(1);
    expect(count("filters")).toBe(0);
    await set({ onSuccessActivateScript: id });
    expect(replies()).toBe(1);
    expect(count("filters")).toBe(1);
    await set({ onSuccessDeactivateScript: true });
    expect(replies()).toBe(1);
    await set({ destroy: [id, res.created!.b!.id!] });
    expect(replies()).toBe(1);
    expect(await enabled()).toBe(true);
  });
});
