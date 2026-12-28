// Where the proxy connects for a server typed on its page: never to a cloud's
// metadata service, however the name is written or changes its address between
// the check and the connection.

import net from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderConfig } from "../../src/util/config.js";
import { startFakeImap, type FakeImap } from "./fake-imap.js";

/** One answer per lookup; the last one stays. */
let answers: string[][] = [];
vi.mock("node:dns", async (original) => {
  const real = await original<typeof import("node:dns")>();
  const lookup = async (host: string) => {
    if (host !== "mail.moving.test") throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
    const now = answers.length > 1 ? answers.shift()! : answers[0]!;
    return now.map((address) => ({ address, family: net.isIP(address) }));
  };
  return { ...real, default: { ...real, promises: { ...real.promises, lookup } } };
});

const { isBlockedAddress, ADDRESS_BLOCKED } = await import("../../src/util/allowedAddress.js");
const { openImap } = await import("../../src/imap/client.js");
const { testSmtpSignIn } = await import("../../src/smtp/submit.js");
const { SieveClient } = await import("../../src/sieve/client.js");
const { CardDavClient, davOptions } = await import("../../src/carddav/client.js");
const { testServer } = await import("../../src/admin/test.js");
const { parseServer, toProvider } = await import("../../src/admin/servers.js");

const creds = { mech: "PLAIN" as const, username: "uma@test.local", password: "pw" };
let imap: FakeImap;
beforeAll(async () => {
  imap = await startFakeImap({ "uma@test.local": "pw" });
});
afterAll(() => imap.close());
beforeEach(() => {
  imap.lines.length = 0;
});

const at = (host: string, port: number) => ({ host, port, security: "none" });
function settings(host: string, port = imap.port) {
  const parsed = parseServer({ domains: [], imap: at(host, port), smtp: at(host, port), sieve: at(host, port), carddav: at(host, port) });
  if ("problems" in parsed) throw new Error("not valid");
  return parsed.server;
}
const clients: [string, (p: ProviderConfig) => Promise<unknown>][] = [
  ["IMAP", (p) => openImap({ provider: p, creds })],
  ["SMTP", (p) => testSmtpSignIn(p, creds)],
  ["ManageSieve", (p) => new SieveClient({ ...p.sieve!, creds }).connect()],
  ["CardDAV", (p) => new CardDavClient(davOptions(p.carddav!, creds)).testSignIn()],
];

describe("addresses", () => {
  it.each(["169.254.169.254", "fe80::1", "100.100.100.200", "168.63.129.16", "192.0.0.192", "fd00:ec2::254", "0.0.0.0", "::", "::ffff:169.254.169.254", "64:ff9b::a9fe:a9fe", "64:ff9b:1::a9fe:a9fe", "64:ff9b:1:a9fe:a9:fe00::", "::ffff:0:a9fe:a9fe", "::a9fe:a9fe", "::ffff:0:0:0", "::ffff:0:0:1", "::ffff:0:0:ffff", "::2", "::0.0.1.1", "64:ff9b:1::1"])(
    "%s is never connected to",
    (address) => expect(isBlockedAddress(address)).toBe(true),
  );
  it.each(["10.0.0.5", "192.168.1.10", "127.0.0.1", "::1", "fd00::5", "100.64.0.1", "203.0.113.5", "64:ff9b:1::a00:5", "64:ff9b:1::808:808"])("%s may be a mail server", (address) =>
    expect(isBlockedAddress(address)).toBe(false),
  );
});

describe.each(clients)("%s to a server from the page", (_name, connect) => {
  const codeOf = async (host: string) => {
    let e = await connect(toProvider(settings(host))).then(() => null, (e: unknown) => e as { code?: string; cause?: unknown });
    while (e && e.code !== ADDRESS_BLOCKED && e.cause) e = e.cause as typeof e;
    return e?.code;
  };
  it("refuses an address that is not allowed, as a number and behind a name", async () => {
    expect(await codeOf("169.254.169.254")).toBe(ADDRESS_BLOCKED);
    answers = [["10.0.0.1", "169.254.169.254"]];
    expect(await codeOf("mail.moving.test")).toBe(ADDRESS_BLOCKED);
  });
});

describe("a name that changes its address", () => {
  it("doesn't get the test's login to another address than a checked one", async () => {
    answers = [["127.0.0.1"], ["169.254.169.254"]];
    const [result] = await testServer({ server: settings("mail.moving.test"), username: "uma@test.local", password: "pw", services: ["imap"] });
    expect(result!.problem?.code).toBe("address_blocked");
    expect(imap.logins).toBe(0);
  });

  it("works when all its addresses are fine, in whatever order", async () => {
    answers = [["127.0.0.2", "127.0.0.1"]];
    const client = await openImap({ provider: toProvider(settings("mail.moving.test")), creds });
    await client.logout();
    expect(imap.logins).toBe(1);
  });

  it("is left alone in a providers file", async () => {
    const file = { imap: { host: "169.254.0.1", port: 1, secure: false, allowPlaintext: true } } as ProviderConfig;
    const e = await Promise.race([openImap({ provider: file, creds }).catch((e: unknown) => e as { code?: string }), new Promise<{ code: string }>((r) => setTimeout(() => r({ code: "still trying" }), 300))]);
    expect((e as { code?: string }).code).not.toBe(ADDRESS_BLOCKED);
  });
});
