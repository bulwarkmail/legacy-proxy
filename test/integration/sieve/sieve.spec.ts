// SieveScript/* and the vacation responder against real ManageSieve servers,
// with real delivery: Dovecot Pigeonhole with and without `include`, and
// Stalwart, which keeps the name `vacation` for its own script. The
// responder's script of an existing account (written by the proxy before
// RFC 9661 support, as `bulwark-vacation` in the active slot) has to keep
// answering through the move to `vacation`, with the account's filters.
//
// The old setup is written by the proxy as it was before (OLD_PROXY_URL, the
// last main without RFC 9661, which records the script the responder took
// the slot from) and as released in 1.0.0 (V1_PROXY_URL, which doesn't), the
// rest by the one under test (PROXY_URL). Run by .github/workflows/integration.yml;
// skipped unless SIEVE_IT=1.

import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";

import { countMessages, deliver, withSieve, type ManageSieve } from "./mail.js";
import { getVacation, login, scripts, setVacation, upload, call, type Proxy } from "./proxy.js";

const RUN = process.env.SIEVE_IT === "1";
const PROXY = process.env.PROXY_URL ?? "http://127.0.0.1:8080";
const OLD_PROXY = process.env.OLD_PROXY_URL ?? "http://127.0.0.1:8081";
const V1_PROXY = process.env.V1_PROXY_URL ?? "http://127.0.0.1:8082";
const HOST = "127.0.0.1";
const PASS = "pass";

interface Server {
  provider: string;
  container: string;
  imap: number;
  sieve: number;
  lmtp: number;
}

const DOVECOT: Server = { provider: "dovecot", container: "it-dovecot", imap: 24143, sieve: 24190, lmtp: 24024 };
const DOVECOT_NO_INCLUDE: Server = {
  provider: "dovecot-noinclude",
  container: "it-dovecot-noinclude",
  imap: 25143,
  sieve: 25190,
  lmtp: 25024,
};

const FILTERS = 'require ["fileinto", "mailbox"];\r\nif header :contains "subject" "invoice" { fileinto :create "Invoices"; }\r\n';

// A run of the suite gets its own users, so a rerun against the same
// containers starts from empty accounts.
const RUN_ID = Date.now().toString(36);
const user = (name: string) => `${name}-${RUN_ID}`;
const address = (u: string) => `${u}@example.org`;

function sieve<T>(s: Server, u: string, fn: (m: ManageSieve) => Promise<T>): Promise<T> {
  return withSieve(HOST, s.sieve, u, PASS, fn);
}

/** The vacation replies Dovecot has sent to `to` (its sendmail writes them to /tmp/sent). */
function replies(s: Server, to: string): { subject: string }[] {
  const out = execFileSync(
    "docker",
    ["exec", s.container, "sh", "-c", 'for f in /tmp/sent/*.eml; do [ -f "$f" ] && cat "$f" && printf "\\n=====\\n"; done; true'],
    { encoding: "utf8" },
  );
  return out
    .split("\n=====\n")
    .filter((m) => new RegExp(`^To: <?${to.replace(/[.]/g, "\\.")}>?\\s*$`, "mi").test(m))
    .map((m) => ({ subject: /^Subject: (.*)$/im.exec(m)?.[1]?.trim() ?? "" }));
}

let senders = 0;
/** Delivers a message from a new sender, so the responder's once-per-sender memory never hides a reply. */
async function receive(s: Server, u: string, subject: string): Promise<string> {
  const from = `sender${++senders}-${RUN_ID}@ext.example`;
  await deliver(HOST, s.lmtp, { from, to: address(u), subject }, "lmtp");
  return from;
}

/** The account as an earlier proxy left it with the responder on: `bulwark-vacation` in the slot. */
async function oldSetup(s: Server, u: string, proxy = OLD_PROXY): Promise<void> {
  await sieve(s, u, async (m) => {
    await m.put("filters", FILTERS);
    await m.activate("filters");
  });
  const old = await login(proxy, u, PASS, s.provider);
  await setVacation(old, { isEnabled: true, subject: "Away", textBody: "Back on Monday" });
  const list = await sieve(s, u, (m) => m.list());
  expect(list).toContainEqual({ name: "bulwark-vacation", active: true });
}

async function names(s: Server, u: string) {
  return (await sieve(s, u, (m) => m.list())).sort((a, b) => a.name.localeCompare(b.name));
}

(RUN ? describe : describe.skip)("Sieve on Dovecot with include", () => {
  const s = DOVECOT;

  it("keeps an existing responder answering through the move, and runs the filters beside it", async () => {
    const u = user("migrate");
    await oldSetup(s, u);

    // Before: the responder answers and holds the slot, so the filters don't run.
    const a = await receive(s, u, "invoice 1");
    expect(replies(s, a)).toEqual([{ subject: "Away" }]);
    expect(await countMessages(HOST, s.imap, u, PASS, "Invoices")).toBe(0);

    // Reading through the new proxy changes nothing on the server.
    const p = await login(PROXY, u, PASS, s.provider);
    const before = await names(s, u);
    expect(await getVacation(p)).toMatchObject({ isEnabled: true, subject: "Away", textBody: "Back on Monday" });
    const listed = await scripts(p);
    expect(listed.map((x) => [x.name, x.isActive]).sort()).toEqual([["filters", false], ["vacation", true]]);
    expect(await names(s, u)).toEqual(before);
    const b = await receive(s, u, "hello");
    expect(replies(s, b)).toEqual([{ subject: "Away" }]);

    // The first write moves the script and puts a master in the slot.
    await setVacation(p, { subject: "Away until Monday" });
    const after = await names(s, u);
    expect(after.map((x) => x.name)).toEqual(["filters", "main", "vacation"]);
    expect(after.find((x) => x.active)?.name).toBe("main");
    expect(await getVacation(p)).toMatchObject({ isEnabled: true, subject: "Away until Monday" });
    expect((await scripts(p)).map((x) => [x.name, x.isActive]).sort()).toEqual([["filters", true], ["vacation", false]]);
    // The id a client knew the script by survives the move.
    expect((await scripts(p)).find((x) => x.name === "vacation")?.id).toBe(listed.find((x) => x.name === "vacation")?.id);

    const c = await receive(s, u, "invoice 2");
    expect(replies(s, c)).toEqual([{ subject: "Away until Monday" }]);
    expect(await countMessages(HOST, s.imap, u, PASS, "Invoices")).toBe(1);

    // Off: no reply, the filters keep running.
    await setVacation(p, { isEnabled: false });
    expect(await getVacation(p)).toMatchObject({ isEnabled: false, subject: "Away until Monday" });
    const d = await receive(s, u, "invoice 3");
    expect(replies(s, d)).toEqual([]);
    expect(await countMessages(HOST, s.imap, u, PASS, "Invoices")).toBe(2);

    // And on again.
    await setVacation(p, { isEnabled: true });
    const e = await receive(s, u, "invoice 4");
    expect(replies(s, e)).toEqual([{ subject: "Away until Monday" }]);
    expect(await countMessages(HOST, s.imap, u, PASS, "Invoices")).toBe(3);
  });

  it("keeps a responder written by 1.0.0 answering through the move", async () => {
    const u = user("v1");
    await oldSetup(s, u, V1_PROXY);
    const p = await login(PROXY, u, PASS, s.provider);
    expect(await getVacation(p)).toMatchObject({ isEnabled: true, subject: "Away" });
    await setVacation(p, { subject: "Away until Monday" });

    expect((await names(s, u)).map((x) => x.name)).toEqual(["filters", "main", "vacation"]);
    const a = await receive(s, u, "hello");
    expect(replies(s, a)).toEqual([{ subject: "Away until Monday" }]);

    await setVacation(p, { isEnabled: false });
    const b = await receive(s, u, "hello again");
    expect(replies(s, b)).toEqual([]);
  });

  it("moves an existing responder when the filters are saved first, and both keep running", async () => {
    const u = user("filtersave");
    await oldSetup(s, u);
    const p = await login(PROXY, u, PASS, s.provider);
    const filters = (await scripts(p)).find((x) => x.name === "filters")!;
    const blobId = await upload(p, FILTERS.replace("}\r\n", '}\r\nif header :contains "subject" "receipt" { fileinto :create "Receipts"; }\r\n'));
    const r = await call<{ updated?: Record<string, unknown>; notUpdated?: Record<string, unknown> }>(p, "SieveScript/set", {
      update: { [filters.id]: { blobId } },
      onSuccessActivateScript: filters.id,
    });
    expect(r.notUpdated ?? null).toBeNull();

    expect((await names(s, u)).map((x) => x.name)).toEqual(["filters", "main", "vacation"]);
    expect(await getVacation(p)).toMatchObject({ isEnabled: true, subject: "Away" });
    const a = await receive(s, u, "receipt 1");
    expect(replies(s, a)).toEqual([{ subject: "Away" }]);
    expect(await countMessages(HOST, s.imap, u, PASS, "Receipts")).toBe(1);
  });

  it("answers once when the filters include the responder for some senders, as Bulwark writes them", async () => {
    const u = user("narrow");
    const p = await login(PROXY, u, PASS, s.provider);
    await setVacation(p, { isEnabled: true, subject: "Out", textBody: "Out of office" });
    const vip = `vip-${RUN_ID}@ext.example`;
    const blobId = await upload(
      p,
      [
        'require ["include", "fileinto", "mailbox"];',
        `if address :is "from" "${vip}" {`,
        '  include :personal :optional "vacation";',
        "}",
        'if header :contains "subject" "invoice" { fileinto :create "Invoices"; }',
        "",
      ].join("\r\n"),
    );
    const r = await call<{ created?: Record<string, { id: string }>; notCreated?: Record<string, unknown> }>(p, "SieveScript/set", {
      create: { f: { name: "filters", blobId } },
      onSuccessActivateScript: "#f",
    });
    expect(r.notCreated ?? null).toBeNull();
    expect(await getVacation(p)).toMatchObject({ isEnabled: true });

    await deliver(HOST, s.lmtp, { from: vip, to: address(u), subject: "invoice 1" }, "lmtp");
    expect(replies(s, vip)).toEqual([{ subject: "Out" }]);
    expect(await countMessages(HOST, s.imap, u, PASS, "Invoices")).toBe(1);

    const other = await receive(s, u, "invoice 2");
    expect(replies(s, other)).toEqual([]);
    expect(await countMessages(HOST, s.imap, u, PASS, "Invoices")).toBe(2);
  });

  it("leaves a vacation script another client wrote alone, and keeps the responder answering under its old name", async () => {
    const u = user("ownvacation");
    const own = 'require ["vacation"];\r\n# written by another client\r\nvacation :subject "Theirs" "Not ours";\r\n';
    await sieve(s, u, (m) => m.put("vacation", own));
    await oldSetup(s, u);
    const p = await login(PROXY, u, PASS, s.provider);
    await setVacation(p, { subject: "Ours" });

    expect(await sieve(s, u, (m) => m.get("vacation"))).toBe(own);
    expect((await names(s, u)).map((x) => x.name)).toEqual(["bulwark-vacation", "filters", "main", "vacation"]);
    const a = await receive(s, u, "invoice 1");
    expect(replies(s, a)).toEqual([{ subject: "Ours" }]);
    expect(await countMessages(HOST, s.imap, u, PASS, "Invoices")).toBe(1);
  });
});

(RUN ? describe : describe.skip)("Sieve on Dovecot without include", () => {
  const s = DOVECOT_NO_INCLUDE;

  it("keeps an existing responder answering through the move, and gives the filters their slot back when it is off", async () => {
    const u = user("noinclude");
    await oldSetup(s, u);
    const p = await login(PROXY, u, PASS, s.provider);
    await setVacation(p, { subject: "Away until Monday" });

    const after = await names(s, u);
    expect(after).toEqual([{ name: "filters", active: false }, { name: "vacation", active: true }]);
    const a = await receive(s, u, "hello");
    expect(replies(s, a)).toEqual([{ subject: "Away until Monday" }]);

    await setVacation(p, { isEnabled: false });
    expect(await names(s, u)).toEqual([{ name: "filters", active: true }, { name: "vacation", active: false }]);
    const b = await receive(s, u, "invoice 1");
    expect(replies(s, b)).toEqual([]);
    expect(await countMessages(HOST, s.imap, u, PASS, "Invoices")).toBe(1);
  });
});

(RUN ? describe : describe.skip)("Sieve on Stalwart", () => {
  const SP = process.env.STALWART_PASS ?? "";
  const S = { provider: "stalwart", imap: 26143, sieve: 26190, smtp: 26025 };
  const alice = "alice@example.org";

  /** Waits for the vacation reply with `subject` in the sender's inbox: Stalwart delivers it locally. */
  async function replyArrives(to: string, subject: string): Promise<number> {
    for (let i = 0; i < 30; i++) {
      const n = await countMessages(HOST, S.imap, to, SP, "INBOX", `SUBJECT "${subject}"`);
      if (n > 0) return n;
      await new Promise((r) => setTimeout(r, 1000));
    }
    return 0;
  }

  it("keeps an existing responder answering where the server keeps the name vacation, and runs the filters beside it", async () => {
    await withSieve(HOST, S.sieve, alice, SP, async (m) => {
      await m.put("filters", FILTERS);
      await m.activate("filters");
    });
    const old = await login(OLD_PROXY, alice, SP, S.provider);
    await setVacation(old, { isEnabled: true, subject: "Away", textBody: "Back on Monday" });
    expect(await withSieve(HOST, S.sieve, alice, SP, (m) => m.list())).toContainEqual({ name: "bulwark-vacation", active: true });
    await deliver(HOST, S.smtp, { from: "bob@example.org", to: alice, subject: "hello" }, "smtp");
    expect(await replyArrives("bob@example.org", "Away")).toBe(1);

    const p = await login(PROXY, alice, SP, S.provider);
    await setVacation(p, { subject: "Away until Monday" });
    // Stalwart refuses `vacation`, so the script stays under its old name and a master runs it.
    const after = (await withSieve(HOST, S.sieve, alice, SP, (m) => m.list())).sort((a, b) => a.name.localeCompare(b.name));
    expect(after).toEqual([
      { name: "bulwark-vacation", active: false },
      { name: "filters", active: false },
      { name: "main", active: true },
    ]);
    expect(await getVacation(p)).toMatchObject({ isEnabled: true, subject: "Away until Monday" });

    await deliver(HOST, S.smtp, { from: "carol@example.org", to: alice, subject: "invoice 1" }, "smtp");
    expect(await replyArrives("carol@example.org", "Away until Monday")).toBe(1);
    expect(await countMessages(HOST, S.imap, alice, SP, "Invoices")).toBe(1);
  });
});
